import { computed, defineComponent, h, type PropType } from 'vue';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { remoteProtocolMeta, remoteProtocols, type RemoteProtocol } from '../remote/profile-model';
import { connectionIcon } from './connection-mount';

export type ConnectionCreateType = 'ssh' | RemoteProtocol;
export const CONNECTION_CREATE_TYPES: readonly ConnectionCreateType[] = ['ssh', ...remoteProtocols];

const protocolIcons: Record<ConnectionCreateType, string> = {
  ssh: 'terminal',
  rdp: remoteProtocolMeta.rdp.icon,
  vnc: remoteProtocolMeta.vnc.icon,
  xdmcp: remoteProtocolMeta.xdmcp.icon,
  ftp: remoteProtocolMeta.ftp.icon,
  telnet: remoteProtocolMeta.telnet.icon,
  serial: remoteProtocolMeta.serial.icon,
};

const descriptionKeys: Record<ConnectionCreateType, string> = {
  ssh: 'connections:form.type_desc_ssh',
  rdp: 'connections:form.type_desc_rdp',
  vnc: 'connections:form.type_desc_vnc',
  xdmcp: 'connections:form.type_desc_xdmcp',
  ftp: 'connections:form.type_desc_ftp',
  telnet: 'connections:form.type_desc_telnet',
  serial: 'connections:form.type_desc_serial',
};

export const ConnectionTypeSwitcher = defineComponent({
  name: 'ConnectionTypeSwitcher',
  props: {
    modelValue: {
      type: String as PropType<ConnectionCreateType>,
      required: true,
    },
    language: {
      type: String,
      default: '',
    },
    includeSsh: {
      type: Boolean,
      default: true,
    },
    disabled: {
      type: Boolean,
      default: false,
    },
    showHint: {
      type: Boolean,
      default: true,
    },
    tr: {
      type: Function as PropType<(key: string, params?: Record<string, unknown>) => string>,
      required: true,
    },
    protocolLabel: {
      type: Function as PropType<(protocol: string) => string>,
      required: true,
    },
    onSelect: {
      type: Function as PropType<(type: ConnectionCreateType) => void>,
      required: true,
    },
  },
  setup(props) {
    const items = computed<readonly ConnectionCreateType[]>(() =>
      props.includeSsh ? CONNECTION_CREATE_TYPES : remoteProtocols
    );
    const labelFor = (type: ConnectionCreateType) =>
      type === 'ssh' ? 'SSH' : props.protocolLabel(type);
    const handleChange = (value: string | string[]) => {
      if (props.disabled || typeof value !== 'string' || !value || value === props.modelValue) return;
      if (!items.value.includes(value as ConnectionCreateType)) return;
      props.onSelect(value as ConnectionCreateType);
    };

    return () => {
      // 显式读取 language prop，确保切换界面语言时切换器立即重渲染。
      void props.language;
      const label = props.tr('connections:form.type_switcher_label', { defaultValue: '连接类型' });
      const hint = props.tr('connections:form.type_switcher_hint', {
        defaultValue: '点击直接切换协议，已填写的名称、主机与分组会自动保留',
      });
      return h('div', { class: 'connection-type-switcher' }, [
        h('div', { class: 'connection-type-switcher-head' }, [
          h('span', { class: 'connection-type-switcher-label' }, label),
          props.showHint ? h('span', { class: 'connection-type-switcher-hint' }, hint) : null,
        ]),
        h(
          ToggleGroup,
          {
            type: 'single',
            modelValue: props.modelValue,
            disabled: props.disabled,
            class: 'connection-type-switcher-group',
            'aria-label': label,
            onChange: handleChange,
          },
          {
            default: () =>
              items.value.map(type => {
                const name = labelFor(type);
                const desc = props.tr(descriptionKeys[type]);
                return h(
                  ToggleGroupItem,
                  {
                    key: type,
                    value: type,
                    variant: 'outline',
                    class: ['connection-type-option', `protocol-${type}`],
                    'data-connection-type': type,
                    title: `${name} · ${desc}`,
                    'aria-label': `${name} · ${desc}`,
                  },
                  {
                    default: () => [
                      h('span', { class: 'connection-type-option-icon', 'aria-hidden': 'true' }, [
                        connectionIcon(protocolIcons[type]),
                      ]),
                      h('span', { class: 'connection-type-option-copy' }, [
                        h('strong', { class: 'connection-type-option-title' }, name),
                        h('small', { class: 'connection-type-option-desc' }, desc),
                      ]),
                    ],
                  }
                );
              }),
          }
        ),
      ]);
    };
  },
});
