import { computed, onUnmounted, reactive, ref, watch, type Ref } from 'vue';
import type { SpectatorAccess, SpectatorDecision, TRoomState } from '@avalon/types';
import { socket } from '@/api/socket';

export function useSpectatorAccess(
  roomID: () => string,
  room: Ref<TRoomState>,
  userID: Ref<string | undefined>,
  snapshotRevision: Ref<number>,
) {
  const active = computed(() => {
    const state = room.value;
    return (
      state?.roomID === roomID() &&
      !state.ai &&
      !state.archived &&
      (state.stage !== 'started' || state.game.stage !== 'end')
    );
  });
  const mode = computed(() => {
    if (!active.value || !userID.value) return;
    if (room.value.leaderID === userID.value) return 'host';
    if (!room.value.players.some((player) => player.id === userID.value)) return 'viewer';
  });
  const access = ref<SpectatorAccess>();
  const failed = ref(false);
  const busy = ref(false);
  let revision = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function reset() {
    revision++;
    clearTimeout(retry);
    access.value = undefined;
    failed.value = false;
    busy.value = false;
  }
  async function refresh() {
    if (!mode.value || !socket.connected) return;
    const current = ++revision;
    clearTimeout(retry);
    try {
      const result = await socket.timeout(8000).emitWithAck('getSpectatorAccess', roomID());
      if (current !== revision) return;
      if ('error' in result) throw Error(result.error);
      failed.value = false;
      access.value = result;
      if (result.status === 'declined') retry = setTimeout(refresh, result.retryAfterMs);
    } catch {
      if (current === revision) failed.value = true;
    }
  }
  const changed = (id: string) => {
    if (id === roomID()) void refresh();
  };
  const disclosed = (id: string, ids: string[]) => {
    if (active.value && id === roomID()) room.value.roleSpectatorIDs = ids;
  };
  watch(
    [roomID, userID, mode, snapshotRevision],
    () => {
      reset();
      void refresh();
    },
    { immediate: true },
  );

  // Refresh after the deal and when the two Lancelots can exchange roles.
  watch(
    () => {
      const state = room.value;
      if (!active.value || state.stage !== 'started' || mode.value !== 'viewer') return;
      return state.game.stage === 'switchLancelots' ? 'switch' : state.game.mission;
    },
    () => {
      if (userID.value && room.value?.roleSpectatorIDs?.includes(userID.value)) void refresh();
    },
  );

  async function submit(requestID?: string, decision?: SpectatorDecision) {
    if (busy.value || !mode.value || !socket.connected) return;
    busy.value = true;
    const id = roomID();
    const account = userID.value;
    try {
      const result =
        requestID && decision
          ? await socket.timeout(8000).emitWithAck('decideSpectatorAccess', id, requestID, decision)
          : await socket.timeout(8000).emitWithAck('requestSpectatorAccess', id);
      if (result !== true) throw Error(result.error);
    } catch {
      if (id === roomID() && account === userID.value) {
        failed.value = true;
        void refresh();
      }
    } finally {
      if (id === roomID() && account === userID.value) busy.value = false;
    }
  }
  socket.on('spectatorAccessChanged', changed);
  socket.on('roleSpectatorsUpdated', disclosed);
  socket.on('disconnect', reset);
  onUnmounted(() => {
    reset();
    socket.off('spectatorAccessChanged', changed);
    socket.off('roleSpectatorsUpdated', disclosed);
    socket.off('disconnect', reset);
  });

  const roles = computed(() => {
    if (mode.value !== 'viewer' || !userID.value || !room.value.roleSpectatorIDs?.includes(userID.value)) return;
    if (access.value?.status === 'approved') return access.value.roles;
  });
  return reactive({ active, access, busy, failed, refresh, submit, roles });
}
