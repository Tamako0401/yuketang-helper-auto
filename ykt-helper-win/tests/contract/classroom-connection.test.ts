import { effectScope, nextTick, reactive } from 'vue';
import type * as Vue from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserEnvironment, DefaultAppSettings } from '@ykt/contracts';
import AssistantPanel from '../../apps/desktop/renderer/src/components/AssistantPanel.vue';

vi.mock('vue', async (importOriginal) => ({
  ...(await importOriginal<typeof Vue>()),
  onMounted: vi.fn(),
  onUnmounted: vi.fn(),
  useSSRContext: () => ({ modules: new Set() }),
}));

let scope: ReturnType<typeof effectScope> | undefined;

afterEach(() => {
  scope?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('classroom connection', () => {
  it('keeps the requested lesson when opening its official tab changes the environment', async () => {
    const { panel, api, props, connection } = setupPanel();
    const connecting = panel.connectLesson();
    props.environment = BrowserEnvironment.Changjiang;
    await nextTick();
    connection.resolve();
    await connecting;

    expect(api.connectLesson).toHaveBeenCalledWith(
      BrowserEnvironment.Standard,
      'lesson-2',
    );
    expect(panel.selectedLessonId.value).toBe('lesson-2');
    expect(api.listProblems).toHaveBeenLastCalledWith('lesson-2');
    expect(api.listPresentations).toHaveBeenLastCalledWith('lesson-2');
  });

  it('keeps a new selection made while the previous classroom is connecting', async () => {
    const { panel, api, connection } = setupPanel();
    const connecting = panel.connectLesson();
    panel.setLesson('lesson-1');
    connection.resolve();
    await connecting;

    expect(panel.selectedLessonId.value).toBe('lesson-1');
    expect(api.listPresentations).toHaveBeenLastCalledWith('lesson-1');
  });

  it('reports an empty collection and accepts content that arrives later', async () => {
    const { panel, api, connection } = setupPanel();
    connection.resolve();
    await panel.connectLesson();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(panel.infoMessage.value).toContain('暂未收到题目或课件');

    api.listPresentations.mockResolvedValue([
      { id: 'presentation-1', slides: [] },
    ]);
    await panel.loadLessonData();
    expect(panel.infoMessage.value).toBe('已同步 1 份课件、0 道题目');
  });
});

function setupPanel() {
  vi.useFakeTimers();
  const connection = Promise.withResolvers<void>();
  const lesson = { id: 'lesson-1', status: 'active' };
  const api = {
    connectLesson: vi.fn(() => connection.promise),
    getSettings: vi.fn(async () => DefaultAppSettings),
    getUser: vi.fn(async () => null),
    getNetworkSnapshot: vi.fn(async () => ({ entries: [] })),
    listAiProfiles: vi.fn(async () => []),
    listLessons: vi.fn(async () => [lesson]),
    listProblems: vi.fn(async () => []),
    listPresentations: vi.fn<() => Promise<Array<{ id: string; slides: [] }>>>(
      async () => [],
    ),
  };
  vi.stubGlobal('window', { yuketang: api });
  const props = reactive({
    page: 'classroom',
    environment: BrowserEnvironment.Standard as BrowserEnvironment,
    runtime: undefined,
    browserUrl: undefined,
    collapsed: false,
  });
  scope = effectScope();
  const panel = scope.run(() =>
    (AssistantPanel as any).setup(props, { expose: vi.fn(), emit: vi.fn() }),
  );
  panel.selectedLessonId.value = 'lesson-2';
  return { panel, props, api, connection };
}
