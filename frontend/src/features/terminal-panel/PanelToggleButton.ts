import {defineComponent, h} from 'vue';
import {TermaButton} from '@/shared/ui/TermaButton';
import {keepTerminalKeyboardClosed} from '@/shared/browser-ui';
import {settingsIcon} from '../settings/settings-icon';
import {tr} from '@/shared/i18n/workspace-bootstrap';
import {terminalPanel} from './panel-runtime';

export const PanelToggleButton = defineComponent({
  name: 'PanelToggleButton',
  setup() {
    return () => {
      const visible = terminalPanel.visible(), title = tr(`terminal:panel.${visible ? 'hide' : 'show'}`);
      return h(TermaButton, {
        class: 'icon-button mobile-terminal-panel-toggle',
        title,
        'aria-label': title,
        'aria-controls': 'terminalPanelWorkspace',
        'aria-pressed': String(visible),
        onPointerdown: keepTerminalKeyboardClosed,
        'data-action': 'static-terminal-panel-toggle',
        'data-terminal-panel-toggle': ''
      }, () => settingsIcon('panel-bottom'));
    };
  }
});
