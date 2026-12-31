import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { MacOsVisibilityMode } from '../../bindings/MacOsVisibilityMode';

interface MacOsVisibilitySettingProps {
  mode: MacOsVisibilityMode;
  onChange: (mode: MacOsVisibilityMode) => void;
}

const VISIBILITY_OPTIONS: ReadonlyArray<{
  value: MacOsVisibilityMode;
  showMenuBar: boolean;
  showDock: boolean;
}> = [
  { value: 'both', showMenuBar: true, showDock: true },
  { value: 'dock', showMenuBar: false, showDock: true },
  { value: 'menuBar', showMenuBar: true, showDock: false },
];

export const MacOsVisibilitySetting: React.FC<MacOsVisibilitySettingProps> = ({
  mode,
  onChange,
}) => {
  const { t } = useTranslation();
  const groupLabelId = useId();
  const descriptionId = useId();

  const optionLabel = (value: MacOsVisibilityMode) => {
    switch (value) {
      case 'both':
        return t($ => $.settings.lookAndFeel.macosVisibilityBoth);
      case 'dock':
        return t($ => $.settings.lookAndFeel.macosVisibilityDockOnly);
      case 'menuBar':
        return t($ => $.settings.lookAndFeel.macosVisibilityMenuBarOnly);
    }
  };

  const activeNote = mode === 'menuBar'
    ? t($ => $.settings.lookAndFeel.macosVisibilityMenuBarOnlyNote)
    : mode === 'dock'
      ? t($ => $.settings.lookAndFeel.macosVisibilityDockOnlyNote)
      : t($ => $.settings.lookAndFeel.macosVisibilityBothNote);

  return (
    <div className="mac-settings-row settings-choice-row">
      <div className="settings-row-label">
        <span id={groupLabelId}>{t($ => $.settings.lookAndFeel.macosVisibility)}</span>
        <small id={descriptionId}>{t($ => $.settings.lookAndFeel.macosVisibilityDescription)}</small>
      </div>
      <div className="flex flex-col gap-2 min-w-0">
        <div
          className="macos-visibility-grid"
          role="radiogroup"
          aria-labelledby={groupLabelId}
          aria-describedby={descriptionId}
        >
          {VISIBILITY_OPTIONS.map(({ value, showMenuBar, showDock }) => {
            const active = mode === value;
            return (
              <label
                key={value}
                className="macos-visibility-option"
                data-active={active}
              >
                <input
                  type="radio"
                  name="macos-visibility-mode"
                  value={value}
                  checked={active}
                  onChange={() => onChange(value)}
                  className="visually-hidden"
                />
                <span className="macos-visibility-preview" aria-hidden="true">
                  <span className="macos-visibility-preview-menubar">
                    <span
                      className={`macos-visibility-preview-dot ${
                        showMenuBar ? 'is-highlighted' : ''
                      }`}
                    />
                  </span>
                  <span className="macos-visibility-preview-stage" />
                  <span className="macos-visibility-preview-dock-wrap">
                    <span
                      className={`macos-visibility-preview-dock ${
                        showDock ? 'is-highlighted' : ''
                      }`}
                    />
                  </span>
                </span>
                <span className="macos-visibility-option-label">{optionLabel(value)}</span>
              </label>
            );
          })}
        </div>
        <p className="text-[11px] leading-relaxed text-text-muted m-0">{activeNote}</p>
      </div>
    </div>
  );
};
