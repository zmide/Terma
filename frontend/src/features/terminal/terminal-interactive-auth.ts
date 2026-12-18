import {h} from 'vue';
import {showOperationsModal} from '../operations/operations-modal';
import type {ModalBinding} from '../operations/operations-types';
import {TermaButton} from '@/shared/ui/TermaButton';
import {translate as tr} from '@/shared/i18n/runtime';
import '@/styles/terminal-authentication.css';

type Challenge = {
  id: string;
  name: string;
  instructions: string;
  prompts: Array<{prompt: string; echo: boolean}>;
  peer?: {host: string; port: number; user: string; role: 'jump' | 'target'};
};
function challengeFrom(value: Record<string, unknown>): Challenge | null {
  if (typeof value.id !== 'string' || !/^[a-f0-9-]{36}$/.test(value.id)
    || typeof value.name !== 'string' || value.name.length > 256
    || typeof value.instructions !== 'string' || value.instructions.length > 2048
    || !Array.isArray(value.prompts) || !value.prompts.length || value.prompts.length > 8) return null;
  const prompts: Challenge['prompts'] = [];
  for (const input of value.prompts) {
    if (!input || typeof input !== 'object' || typeof input.prompt !== 'string'
      || input.prompt.length > 512 || typeof input.echo !== 'boolean') return null;
    prompts.push({prompt: input.prompt, echo: input.echo});
  }
  let peer: Challenge['peer'];
  if (value.peer !== undefined) {
    const input = value.peer as Record<string, unknown> | null;
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.host !== 'string' || input.host.length > 512
      || typeof input.user !== 'string' || input.user.length > 256
      || !Number.isInteger(input.port) || Number(input.port) < 1 || Number(input.port) > 65535
      || (input.role !== 'jump' && input.role !== 'target')) return null;
    peer = {host: input.host, port: Number(input.port), user: input.user, role: input.role};
  }
  return {id: value.id, name: value.name, instructions: value.instructions, prompts, peer};
}

export function promptTerminalAuthentication(value: Record<string, unknown>, connectionName: string,
  isCurrent: () => boolean) {
  const challenge = challengeFrom(value);
  let binding: ModalBinding | undefined, settled = false;
  let answers = challenge?.prompts.map(() => '') || [];
  let resolve: (answers: string[] | null) => void = () => {};
  const promise = new Promise<string[] | null>(finish => { resolve = finish; });
  function finish(result: string[] | null) {
    if (settled) return;
    settled = true;
    const accepted = isCurrent() ? result : null;
    answers.fill('');
    document.querySelectorAll<HTMLInputElement>('.terminal-auth-dialog input').forEach(field => {field.value = '';});
    binding?.close();
    resolve(accepted);
  }
  if (!challenge || !isCurrent()) finish(null);
  else binding = showOperationsModal(() => h('form', {
    class: 'modal-card terminal-auth-dialog', role: 'dialog', 'aria-modal': 'true',
    'aria-labelledby': 'terminalAuthTitle',
    onSubmit: (event: Event) => {event.preventDefault(); finish([...answers]);}
  }, [
    h('header', {class: 'terminal-auth-head'}, [
      h('h2', {id: 'terminalAuthTitle'}, tr('terminal:authentication.title'))
    ]),
    h('div', {class: 'operations-body'}, [
    h('p', {class: 'muted'}, connectionName),
    challenge.peer ? h('p', {class: 'terminal-auth-peer'}, tr(
      challenge.peer.role === 'jump' ? 'terminal:authentication.jump_host' : 'terminal:authentication.target_host',
      {host: `${challenge.peer.user}@${challenge.peer.host.includes(':') ? `[${challenge.peer.host}]` : challenge.peer.host}:${challenge.peer.port}`}
    )) : null,
    challenge.name ? h('strong', null, challenge.name) : null,
    challenge.instructions ? h('p', {class: 'terminal-auth-instructions'}, challenge.instructions) : null,
    ...challenge.prompts.map((prompt, index) => h('label', {class: 'terminal-auth-field', key: index}, [
      h('span', null, prompt.prompt || tr('terminal:authentication.response')),
      h('input', {
        id: `terminalAuthResponse${index}`, type: prompt.echo ? 'text' : 'password', value: answers[index],
        autocomplete: 'off', autocapitalize: 'off', spellcheck: false, maxlength: 4096,
        onInput: (event: Event) => {answers[index] = (event.target as HTMLInputElement).value;}
      })
    ])),
    h('p', {class: 'muted'}, tr('terminal:authentication.private'))
    ]),
    h('div', {class: 'actions'}, [
      h(TermaButton, {id: 'terminalAuthCancel', type: 'button', onClick: () => finish(null)},
        () => tr('common:actions.cancel')),
      h(TermaButton, {id: 'terminalAuthSubmit', type: 'submit', class: 'primary'},
        () => tr('common:actions.confirm'))
    ])
  ]), () => finish(null));
  return {promise, dispose: () => finish(null)};
}
