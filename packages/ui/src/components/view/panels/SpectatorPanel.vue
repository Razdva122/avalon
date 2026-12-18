<template>
  <div v-if="ids.length || action" class="spectator-tools">
    <button
      v-if="ids.length"
      type="button"
      class="spectator-notice"
      aria-haspopup="dialog"
      :aria-label="disclosure"
      @click="dialog = 'list'"
    >
      <span :key="ids.length" class="eye material-icons visibility" aria-hidden="true"></span>
      <span class="notice-copy">
        <strong
          >{{ viewers }} <span v-if="ids.length > 1" class="count">{{ ids.length }}</span></strong
        >
        {{ permission }}
      </span>
      <span v-if="!action" class="material-icons chevron_right" aria-hidden="true"></span>
    </button>
    <button
      v-if="action"
      class="spectator-action"
      :class="{ 'spectator-status': status }"
      type="button"
      :aria-label="actionLabel"
      :title="actionLabel"
      :aria-haspopup="failed ? undefined : 'dialog'"
      @click="openAction"
    >
      <span class="material-icons" :class="action.icon" aria-hidden="true"></span>
      <span v-if="!ids.length">{{ action.label }}</span>
      <span v-if="current" class="count">{{ requests.length }}</span>
    </button>
    <div v-if="feedback && !dialog" class="feedback" aria-hidden="true">{{ feedback }}</div>
  </div>
  <span class="sr-only" role="status" aria-atomic="true">{{ disclosure }} {{ actionLabel }}</span>
  <v-dialog
    class="spectator-overlay"
    :model-value="!!dialog"
    max-width="380"
    :aria-label="title"
    @after-leave="restoreFocus"
    @update:model-value="close"
  >
    <v-card v-if="dialog" class="spectator-dialog" rounded="xl" elevation="8">
      <header>
        <span class="material-icons visibility" aria-hidden="true"></span>
        <h2>{{ title }}</h2>
        <span v-if="dialog === 'decide' && requests.length > 1" class="count">{{ requests.length }}</span>
        <button type="button" class="close" autofocus :aria-label="$t('infoMessage.close')" @click="close">
          <span class="material-icons close" aria-hidden="true"></span>
        </button>
      </header>
      <template v-if="dialog === 'decide' && current">
        <div class="applicant" aria-live="polite">
          <UserPreview :key="current.requestID" :userID="current.userID" size="large" />
          <h3>{{ t('spectators.question') }}</h3>
          <p>{{ t('spectators.public') }}</p>
        </div>
        <div class="spectator-choices">
          <v-btn variant="flat" color="inset-hover" :disabled="busy || switching" @click="decide('decline')">{{
            t('spectators.decline')
          }}</v-btn>
          <v-btn
            variant="flat"
            color="primary"
            :disabled="busy || switching || store.state.users[current.userID]?.status !== 'ready'"
            @click="decide('allow')"
            >{{ t('spectators.allow') }}</v-btn
          >
        </div>
        <button type="button" class="block-requests" :disabled="busy || switching" @click="decide('block')">
          <span class="material-icons lock_outline" aria-hidden="true"></span>
          {{ t('spectators.block') }}
        </button>
      </template>
      <template v-else>
        <ul v-if="dialog === 'list'" class="spectator-list">
          <li v-for="id in ids" :key="id"><UserPreview :userID="id" size="large" /></li>
        </ul>
        <div v-if="status" class="status-detail">
          <span class="material-icons" :class="status.icon" aria-hidden="true"></span>
          <div>
            <strong>{{ status.label }}</strong>
            <p v-if="countdown">{{ countdown }}</p>
          </div>
        </div>
        <template v-else-if="canRequest">
          <p>{{ t('spectators.explain') }}</p>
          <v-btn class="send-request" block variant="flat" color="primary" :loading="busy" @click="sendRequest">{{
            t('spectators.send')
          }}</v-btn>
        </template>
      </template>
      <p v-if="failed" role="alert">{{ $t('errors.requestFailed') }}</p>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SpectatorAccess, SpectatorDecision } from '@avalon/types';
import UserPreview from '@/components/user/UserPreview.vue';
import eventBus from '@/helpers/event-bus';
import { useStore } from '@/store';
import { spectatorMessages } from './spectatorMessages';

const props = defineProps<{
  ids: string[];
  started: boolean;
  access?: SpectatorAccess;
  busy: boolean;
  failed: boolean;
}>();
const emit = defineEmits<{
  retry: [];
  request: [];
  decide: [requestID: string, decision: SpectatorDecision];
}>();
const store = useStore();
const { t } = useI18n({ useScope: 'local', messages: spectatorMessages });
const dialog = ref<'list' | 'request' | 'decide'>();
let previousFocus: HTMLElement | null;
watch(dialog, (open, previous) => {
  if (open && !previous && typeof document !== 'undefined') {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
});
function restoreFocus() {
  const focused = document.activeElement;
  if (
    !dialog.value &&
    previousFocus?.isConnected &&
    (focused === document.body || focused?.closest('.spectator-overlay'))
  ) {
    previousFocus.focus({ preventScroll: true });
  }
  previousFocus = null;
}
const viewers = computed(() => t('spectators.viewer', props.ids.length));
const permission = computed(() => t(props.started ? 'spectators.live' : 'spectators.before', props.ids.length));
const disclosure = computed(() => {
  if (!props.ids.length) return '';
  const count = props.ids.length > 1 ? ' (' + props.ids.length + ')' : '';
  return viewers.value + count + ' ' + permission.value;
});
const requests = computed(() => (props.access?.status === 'host' ? props.access.requests : []));
const current = computed(() => requests.value[0]);
const canRequest = computed(() => !store.state.profile || props.access?.status === 'available');
const status = computed(() => {
  const state = props.access?.status;
  if (state === 'pending' || state === 'declined' || state === 'blocked') {
    const icons = { pending: 'schedule', declined: 'history', blocked: 'lock_outline' };
    return { icon: icons[state], label: t('spectators.' + state) };
  }
});
const action = computed(() => {
  if (props.failed) return { icon: 'refresh', label: t('spectators.retry') };
  if (current.value) return { icon: 'person_add', label: t('spectators.requests') };
  if (canRequest.value) return { icon: props.ids.length ? 'add' : 'visibility', label: t('spectators.request') };
  return status.value;
});
const actionLabel = computed(() =>
  current.value ? action.value?.label + ' (' + requests.value.length + ')' : action.value?.label,
);
const title = computed(() => {
  if (dialog.value === 'list') return disclosure.value;
  return t(dialog.value === 'decide' ? 'spectators.incoming' : 'spectators.request');
});

const seconds = ref(0);
const countdown = computed(() => {
  if (!seconds.value) return;
  const time = Math.floor(seconds.value / 60) + ':' + String(seconds.value % 60).padStart(2, '0');
  return t('spectators.again', { time });
});
watch(
  () => props.access,
  (access, _, cleanup) => {
    seconds.value = 0;
    if (access?.status !== 'declined') return;
    const deadline = Date.now() + access.retryAfterMs;
    const tick = () => {
      seconds.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    };
    tick();
    const interval = setInterval(tick, 1000);
    cleanup(() => clearInterval(interval));
  },
  { immediate: true },
);

const feedback = ref('');
watch(
  () => props.access?.status,
  (state, previous, cleanup) => {
    if (dialog.value === 'request' && (!action.value || state === 'approved' || state === 'pending')) close();
    if (dialog.value === 'list' && state === 'pending' && previous === 'available') close();
    if (!status.value || !props.ids.length || !previous || state === previous) return;
    feedback.value = status.value.label;
    const timer = setTimeout(() => {
      feedback.value = '';
    }, 4500);
    cleanup(() => {
      clearTimeout(timer);
      feedback.value = '';
    });
  },
);
watch(
  () => props.ids.length,
  (count) => {
    if (!count && dialog.value === 'list') close();
  },
);
const switching = ref(false);
watch(
  () => current.value?.requestID,
  (id, previous, cleanup) => {
    switching.value = false;
    if (id) {
      // Avoid applying a double click to the next person in the queue.
      if (previous) {
        switching.value = true;
        const timer = setTimeout(() => {
          switching.value = false;
        }, 500);
        cleanup(() => clearTimeout(timer));
      }
      dialog.value = 'decide';
    } else if (dialog.value === 'decide') close();
  },
  { immediate: true },
);
function close() {
  dialog.value = undefined;
}
function openAction() {
  if (props.failed) return emit('retry');
  if (current.value) dialog.value = 'decide';
  else if (!store.state.profile) signIn();
  else dialog.value = 'request';
}
function signIn() {
  close();
  eventBus.emit(
    'openAuthModal',
    () => {
      dialog.value = 'request';
    },
    'join_room',
  );
}
function sendRequest() {
  if (!store.state.profile) signIn();
  else if (props.access?.status === 'available') emit('request');
}
function decide(choice: SpectatorDecision) {
  if (current.value && !switching.value) emit('decide', current.value.requestID, choice);
}
</script>

<style scoped lang="scss">
.spectator-tools,
.spectator-dialog {
  color: rgb(var(--v-theme-text-primary));
  font-size: 0.9375rem;
  line-height: 1.45;
  button {
    touch-action: manipulation;
  }
  button:focus-visible {
    outline: 2px solid rgb(var(--v-theme-primary));
    outline-offset: 2px;
  }
  .material-icons {
    font-size: 20px;
  }
}
.spectator-tools {
  display: flex;
  align-items: stretch;
  position: relative;
  max-width: min(100%, 228px);
  background: rgb(var(--v-theme-inset));
  box-shadow: 0 1px 4px #0002;
  border-radius: 12px;
  button {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    min-width: 44px;
    gap: 8px;
    padding: 5px 12px;
    border-radius: inherit;
    text-align: left;
    line-height: 1.25;
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .spectator-notice {
    padding-inline: 8px;
    gap: 6px;
    font-weight: 400;
    .chevron_right {
      font-size: 16px;
      opacity: 0.65;
    }
  }
  .spectator-action {
    color: rgb(var(--v-theme-primary));
  }
  .spectator-notice + .spectator-action {
    flex-shrink: 0;
    position: relative;
    padding: 0;
    &::before {
      content: '';
      position: absolute;
      left: 0;
      height: 24px;
      border-left: 1px solid rgba(var(--v-theme-text-primary), 0.16);
    }
    .count {
      position: absolute;
      right: 0;
      top: 0;
    }
  }
  .spectator-status {
    color: inherit;
  }
}
.eye {
  padding: 5px;
  border-radius: 50%;
  color: rgb(var(--v-theme-support-accent));
  background: rgba(var(--v-theme-support-accent), 0.14);
}
.notice-copy {
  font-size: 0.75rem;
  strong {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 0.8125rem;
  }
}
.count {
  padding: 0 4px;
  min-width: 16px;
  line-height: 16px;
  text-align: center;
  font-size: 11px;
  font-weight: 700;
  border-radius: 8px;
  background: rgb(var(--v-theme-primary));
  color: rgb(var(--v-theme-on-primary));
}
.notice-copy .count {
  color: rgb(var(--v-theme-support-accent));
  background: rgba(var(--v-theme-support-accent), 0.14);
}
.feedback {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  pointer-events: none;
  padding: 8px 12px;
  background: rgb(var(--v-theme-inset-reverted));
  color: rgb(var(--v-theme-inset));
  border-radius: 10px;
  font-size: 0.8125rem;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.spectator-overlay :deep(.v-overlay__content) {
  border-radius: 24px;
  width: calc(100% - 24px);
  margin: 12px;
}
.spectator-dialog {
  padding: 16px 22px 22px;
  gap: 16px;
  overflow-wrap: anywhere;
  > * {
    flex-shrink: 0;
  }
  header,
  .status-detail,
  .block-requests {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  header {
    margin: -6px -10px -4px 0;
    color: rgb(var(--v-theme-primary));
    h2 {
      font-size: 1rem;
      line-height: 1.3;
      text-wrap: balance;
    }
  }
  button.close {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    margin-left: auto;
    border-radius: 50%;
    color: rgb(var(--v-theme-text-primary));
    &:focus-visible {
      outline-offset: -5px;
    }
  }
  :deep(.user-preview.user-preview--large .user-preview__name) {
    max-width: 100%;
    white-space: normal;
    font-size: 1rem;
    text-overflow: clip;
  }
  :deep(.user-preview.user-preview--large .user-preview__avatar) {
    flex-shrink: 0;
    width: 36px;
    height: 36px;
  }
  :deep(.v-btn) {
    height: auto;
    min-height: 46px;
    min-width: 0;
    border-radius: 12px;
    letter-spacing: normal;
    text-transform: none;
    padding: 8px;
    font-weight: 600;
    font-size: 0.9375rem;
  }
  :deep(.v-btn__content) {
    white-space: normal;
    min-width: 0;
    line-height: 1.3;
  }
  p {
    margin: 0;
    color: rgba(var(--v-theme-text-primary), 0.8);
  }
}
.applicant {
  text-align: center;
  :deep(.user-preview.user-preview--large) {
    flex-direction: column;
    margin: 0 0 14px;
    gap: 8px;
    .user-preview__avatar {
      width: 60px;
      height: 60px;
      outline: 2px solid rgba(var(--v-theme-support-accent), 0.38);
      outline-offset: 2px;
    }
    .user-preview__name {
      font-size: 1.125rem;
      margin: 0 !important;
      font-weight: 700;
    }
  }
  h3 {
    font-size: 1.125rem;
    line-height: 1.3;
    margin-bottom: 6px;
    text-wrap: balance;
  }
  p {
    text-wrap: pretty;
  }
}
.spectator-choices {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.block-requests {
  min-height: 44px;
  margin: -8px 0 -10px;
  justify-content: center;
  border-radius: 12px;
  color: color-mix(in srgb, rgb(var(--v-theme-error)) 52%, currentColor);
  font-size: 0.8125rem;
  line-height: 1.35;
  font-weight: 500;
  text-wrap: balance;
  &:disabled {
    opacity: 0.55;
  }
  .material-icons {
    font-size: 17px;
  }
}
.status-detail {
  padding: 12px;
  background: rgb(var(--v-theme-bg-app));
  border-radius: 12px;
  font-variant-numeric: tabular-nums;
}
.spectator-list {
  list-style: none;
  padding: 0;
  max-height: 40dvh;
  overflow-y: auto;
  li + li {
    padding-top: 10px;
    margin-top: 10px;
    border-top: 1px solid rgba(var(--v-theme-text-primary), 0.12);
  }
  :deep(.user-preview) {
    margin: 0;
  }
}
@media (hover: hover) {
  .spectator-tools button:hover,
  .spectator-dialog button.close:hover,
  .block-requests:hover {
    background: rgb(var(--v-theme-inset-hover));
  }
}
@media (prefers-reduced-motion: no-preference) {
  .eye {
    animation: disclose 1.6s ease-out;
  }
  @keyframes disclose {
    from {
      background: rgba(var(--v-theme-support-accent), 0.25);
      box-shadow: 0 0 0 2px rgba(var(--v-theme-support-accent), 0.5);
    }
  }
}
@media (max-width: 374px), (max-height: 360px) {
  .spectator-tools .eye {
    padding: 0;
    background: none;
  }
  .spectator-tools .spectator-notice {
    padding-inline: 6px;
    gap: 5px;
  }
  .spectator-dialog {
    padding-inline: 16px;
  }
}
</style>
