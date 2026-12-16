// Observe WebKit's *native* GTK3 draw, after its default handler. DOM layout,
// requestAnimationFrame and web-process snapshots can all succeed even when
// the UI process failed to import the backing buffer.
use super::{classify_pixels, Probe, SAMPLE_HEIGHT, SAMPLE_WIDTH};
use gtk::cairo::{Context, Filter, Format, ImageSurface, SurfacePattern};
use gtk::{glib, prelude::*, Widget};
use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;
use tokio::sync::oneshot;

pub(super) fn track(window: &tauri::WebviewWindow, revision: super::SurfaceRevision) {
    let _ = window.with_webview(move |platform| {
        let widget = platform.inner().upcast::<Widget>();
        let unmap = revision.clone();
        widget.connect_unmap(move |_| unmap.invalidate());
        for property in ["is-loading", "scale-factor"] {
            let revision = revision.clone();
            widget.connect_notify_local(Some(property), move |_, _| revision.invalidate());
        }
        let size = Cell::new((widget.allocated_width(), widget.allocated_height()));
        widget.connect_size_allocate(move |_, allocation| {
            let next = (allocation.width(), allocation.height());
            if size.replace(next) != next {
                revision.invalidate();
            }
        });
    });
}

pub(super) async fn observe(window: &tauri::WebviewWindow) -> Probe {
    let (tx, rx) = oneshot::channel();
    if window
        .with_webview(move |platform| {
            if tx.is_closed() {
                return;
            }
            let widget = platform.inner().upcast::<Widget>();
            if !widget.is_drawable() {
                return;
            }
            glib::spawn_future_local(async move {
                if !tx.is_closed() && widget.is_drawable() {
                    let _ = tx.send(next_frame(&widget).await);
                }
            });
        })
        .is_err()
    {
        return Probe::Inconclusive;
    }
    // Bound the wait even if the GTK main loop itself has stopped dispatching.
    tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(Probe::Inconclusive)
}

async fn next_frame(widget: &Widget) -> Probe {
    let size = (widget.allocated_width(), widget.allocated_height());
    let (tx, rx) = oneshot::channel();
    let pending = Rc::new(Cell::new(Some(tx)));
    let connected = Rc::downgrade(&pending);
    let handler = widget.connect_local("draw", true, move |args| {
        if let Some(reply) = pending.take() {
            let sample = args
                .get(1)
                .and_then(|arg| arg.get::<Context>().ok())
                .and_then(|cr| sample_frame(&cr, size))
                .unwrap_or(Probe::Inconclusive);
            // GDK can composite a GL texture directly, bypassing the Cairo
            // buffer. An empty underlay in this path does not prove failure.
            let sample = if sample == Probe::Blank && gtk::gdk::GLContext::current().is_some() {
                Probe::Inconclusive
            } else {
                sample
            };
            // A partial damage event may precede our full invalidation.
            if sample == Probe::Inconclusive {
                pending.set(Some(reply));
            } else {
                let _ = reply.send(sample);
            }
        }
        Some(false.to_value())
    });
    // Invalidate through GTK rather than drawing the widget offscreen. This
    // also repairs stale damage when a mapped window missed its first expose.
    widget.queue_draw();
    let result = glib::future_with_timeout(Duration::from_secs(2), rx).await;
    // Widget destruction can disconnect the handler during the await.
    // Only its closure owns a strong reference to the pending reply.
    if connected.upgrade().is_none() {
        return Probe::Inconclusive;
    }
    widget.disconnect(handler);
    if !widget.is_drawable() || size != (widget.allocated_width(), widget.allocated_height()) {
        return Probe::Inconclusive;
    }
    result
        .ok()
        .and_then(Result::ok)
        .unwrap_or(Probe::Inconclusive)
}

fn sample_frame(cr: &Context, (width, height): (i32, i32)) -> Option<Probe> {
    cr.status().ok()?;
    if width < SAMPLE_WIDTH || height < SAMPLE_HEIGHT {
        return None;
    }
    // Never infer blankness from a partial invalidation, even one with a
    // bounding box as large as the view. Ignore the outer window contour.
    let inset = 8.0;
    let (w, h) = (f64::from(width), f64::from(height));
    let clips = cr.copy_clip_rectangle_list().ok()?;
    if !clips.iter().any(|r| {
        r.x() <= inset
            && r.y() <= inset
            && r.x() + r.width() >= w - inset
            && r.y() + r.height() >= h - inset
    }) {
        return None;
    }

    // The draw context is widget-relative. Its matrix accounts for GTK
    // translations, while Cairo applies the target's device scale/offset.
    // No desktop capture, full-window copy, stored images or pixel logging.
    let source = SurfacePattern::create(cr.group_target());
    source.set_matrix(cr.matrix());
    source.set_filter(Filter::Nearest);
    let mut image = ImageSurface::create(Format::ARgb32, SAMPLE_WIDTH, SAMPLE_HEIGHT).ok()?;
    {
        let copy = Context::new(&image).ok()?;
        copy.scale(
            f64::from(SAMPLE_WIDTH) / (w - 2.0 * inset),
            f64::from(SAMPLE_HEIGHT) / (h - 2.0 * inset),
        );
        copy.translate(-inset, -inset);
        copy.set_source(source).ok()?;
        copy.paint().ok()?;
    }
    let pixels = image.data().ok()?;
    Some(classify_pixels(&pixels))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_widget_pixels_after_scale_translation_and_repaint_without_touching_the_target() {
        for scale in [1., 2.] {
            let surface =
                ImageSurface::create(Format::ARgb32, (640. * scale) as i32, (480. * scale) as i32)
                    .unwrap();
            surface.set_device_scale(scale, scale);
            surface.set_device_offset(-24., -16.);
            let cr = Context::new(&surface).unwrap();
            // Content outside the WebView must not turn a blank into a pass.
            cr.set_source_rgb(0., 0., 0.);
            cr.paint().unwrap();
            cr.translate(96., 48.);
            cr.rectangle(0., 0., 400., 300.);
            cr.clip();
            cr.set_source_rgb(1., 1., 1.);
            cr.paint().unwrap();
            let matrix = cr.matrix();
            let clip = cr.clip_extents().unwrap();
            assert_eq!(sample_frame(&cr, (400, 300)), Some(Probe::Blank));
            assert_eq!(cr.matrix(), matrix);
            assert_eq!(cr.clip_extents().unwrap(), clip);
            cr.set_source_rgb(0., 0., 0.);
            cr.rectangle(22., 16., 60., 12.);
            cr.fill().unwrap();
            assert_eq!(sample_frame(&cr, (400, 300)), Some(Probe::Healthy));
        }
    }

    #[test]
    fn ignores_unpainted_transparency_and_disjoint_damage_with_full_extents() {
        let surface = ImageSurface::create(Format::ARgb32, 640, 480).unwrap();
        let cr = Context::new(&surface).unwrap();
        assert_eq!(sample_frame(&cr, (640, 480)), Some(Probe::Inconclusive));
        cr.set_source_rgb(0., 0., 0.);
        cr.paint().unwrap();
        assert_eq!(sample_frame(&cr, (640, 480)), Some(Probe::Blank));
        assert_eq!(sample_frame(&cr, (0, 0)), None);
        cr.save().unwrap();
        cr.rectangle(0., 0., 640., 64.);
        cr.rectangle(0., 416., 640., 64.);
        cr.clip();
        assert_eq!(sample_frame(&cr, (640, 480)), None);
        cr.restore().unwrap();
        cr.set_source_rgb(1., 1., 1.);
        cr.rectangle(24., 24., 120., 30.);
        cr.fill().unwrap();
        assert_eq!(sample_frame(&cr, (640, 480)), Some(Probe::Healthy));
    }
}
