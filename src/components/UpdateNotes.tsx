import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';

// Render the changelog's small Markdown subset as text. Never load remote
// images, interpret HTML, or make links from release metadata actionable.
function inline(text: string) {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) => {
    if (index % 2 === 0) return part;
    return part.startsWith('`')
      ? <code key={index} className="rounded bg-bg-input px-1">{part.slice(1, -1)}</code>
      : <strong key={index} className="font-semibold text-text-primary">{part.slice(2, -2)}</strong>;
  });
}

function NotesBody({ body }: { body: string }) {
  // A valid manifest can still contain megabytes of line breaks or markup.
  // Bound both text processing and the number of elements in the webview.
  const preview = body.slice(0, 16_384);
  const lines = preview.split(/\r?\n/, 257);
  const clipped = lines.length > 256 || preview.length < body.length;
  const visible = lines.slice(0, 256).map(line => line.trim());
  const blocks = [];
  for (let i = 0; i < visible.length;) {
    const line = visible[i];
    if (/^[-*+]\s+/.test(line)) {
      const items = [];
      while (i < visible.length && /^[-*+]\s+/.test(visible[i])) {
        items.push(<li key={i}>{inline(visible[i].slice(2))}</li>);
        i++;
      }
      blocks.push(<ul key={i} className="list-disc ps-5 space-y-1.5 marker:text-accent">{items}</ul>);
      continue;
    }
    i++;
    if (!line) continue;
    const heading = line.match(/^#{1,6}\s+(.+)/);
    blocks.push(heading
      ? <h4 key={i} className="pt-1 font-semibold text-text-primary">{inline(heading[1])}</h4>
      : <p key={i}>{inline(line)}</p>);
  }
  return <div dir="auto" className="space-y-2 text-[13px] leading-relaxed text-text-secondary select-text">{blocks}{clipped && <p>…</p>}</div>;
}

function PreviousRelease({ tag, body }: { tag: string; body: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="border-t border-border-modal pt-3"
      onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary tabIndex={0} className="cursor-pointer text-xs font-semibold text-text-primary marker:text-accent">
        <bdi>v{tag}</bdi>
      </summary>
      {expanded && <div className="pt-2"><NotesBody body={body} /></div>}
    </details>
  );
}

export const UpdateNotes = memo(function UpdateNotes({ version, notes, history = [] }: {
  version: string;
  notes: string;
  history?: Array<[string, string]>;
}) {
  const { t } = useTranslation();
  if (!notes.trim() && !history.length) return null;
  return (
    <section className="space-y-3 [overflow-wrap:anywhere]">
      <h3 className="text-sm font-semibold text-text-primary">
        {t($ => $.settings.about.releaseNotesLabel)} <bdi className="text-accent">v{version}</bdi>
      </h3>
      {notes.trim() && <NotesBody body={notes} />}
      {history.map(([tag, body]) => (
        <PreviousRelease key={tag} tag={tag} body={body} />
      ))}
    </section>
  );
});
