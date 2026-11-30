import { EventEmitter } from 'node:events';

import { BrowserLessonCollector, NetworkRecorder } from '@ykt/routing';
import { describe, expect, it, vi } from 'vitest';

import { ElectronNetworkObserver } from '../../apps/desktop/main/electron-network-observer.js';

describe('Electron classroom network observer', () => {
  it('collects the full presentation from streamed bytes before the cache is read', async () => {
    const collector = new BrowserLessonCollector();
    const onObservation = vi.fn();
    collector.watchLesson('changjiang', 'lesson-1', null, onObservation);
    const contents = new FakeContents();
    const observer = new ElectronNetworkObserver(
      contents as never,
      new NetworkRecorder(),
      vi.fn(),
      collector,
      false,
    );
    await observer.start();

    const prefix = Buffer.from(
      '{"data":{"id":"presentation-1","slides":[{"id":"',
    );
    const rest = Buffer.from('课件"}]}}');
    const stream = Promise.withResolvers<{ bufferedData: string }>();
    contents.debugger.streamResponse = stream.promise;
    const requestId = 'streamed-presentation';
    const url =
      'https://changjiang.yuketang.cn/api/v3/lesson/presentation/fetch?presentation_id=presentation-1';
    const sendCommand = vi.spyOn(contents.debugger, 'sendCommand');
    contents.debugger.emit('message', {}, 'Network.requestWillBeSent', {
      requestId,
      request: { url },
    });
    expect(sendCommand).toHaveBeenCalledWith('Network.streamResourceContent', {
      requestId,
    });
    contents.debugger.emit('message', {}, 'Network.responseReceived', {
      requestId,
      type: 'Fetch',
      response: { url, status: 200, mimeType: 'application/json' },
    });
    contents.debugger.emit('message', {}, 'Network.dataReceived', {
      requestId,
      dataLength: prefix.length,
    });
    for (const bytes of [rest.subarray(0, 1), rest.subarray(1)]) {
      contents.debugger.emit('message', {}, 'Network.dataReceived', {
        requestId,
        data: bytes.toString('base64'),
        dataLength: bytes.length,
      });
    }
    contents.debugger.emit('message', {}, 'Network.loadingFinished', {
      requestId,
    });
    stream.resolve({ bufferedData: prefix.toString('base64') });

    await vi.waitFor(() => {
      expect(onObservation).toHaveBeenCalledWith({
        type: 'presentation',
        presentation: expect.objectContaining({
          id: 'presentation-1',
          slides: [expect.objectContaining({ id: '课件' })],
        }),
      });
    });
    expect(contents.debugger.cacheReads).toBe(0);
  });

  it('uses the bounded cache when streaming is unavailable and excludes large bodies from diagnostics', async () => {
    const url =
      'https://changjiang.yuketang.cn/api/v3/lesson/presentation/fetch?presentation_id=presentation-1';
    const collector = new BrowserLessonCollector();
    const onObservation = vi.fn();
    collector.watchLesson('changjiang', 'lesson-1', null, onObservation);
    const contents = new FakeContents();
    const recorder = new NetworkRecorder();
    const observer = new ElectronNetworkObserver(
      contents as never,
      recorder,
      vi.fn(),
      collector,
      false,
    );
    await observer.start();
    await observer.setDeepCapture(true);
    contents.debugger.responseBody = JSON.stringify({
      data: {
        id: 'presentation-1',
        slides: [{ id: 'slide-1' }],
        unused: 'x'.repeat(3 * 1024 * 1024),
      },
    });

    contents.debugger.emit('message', {}, 'Network.responseReceived', {
      requestId: 'presentation-request',
      type: 'XHR',
      response: { url, status: 200, mimeType: 'application/json' },
    });
    contents.debugger.emit('message', {}, 'Network.loadingFinished', {
      requestId: 'presentation-request',
      encodedDataLength: 1024,
    });

    await vi.waitFor(() => {
      expect(onObservation).toHaveBeenCalledWith({
        type: 'presentation',
        presentation: expect.objectContaining({
          id: 'presentation-1',
          slides: [expect.objectContaining({ id: 'slide-1' })],
        }),
      });
      expect(recorder.entries).toHaveLength(0);
    });
  });

  it('forwards successful browser answer responses without deep capture', async () => {
    const collector = new BrowserLessonCollector();
    const observations: unknown[] = [];
    collector.watchLesson('standard', 'lesson-1', 'presentation-1', (value) => {
      observations.push(value);
    });
    await collector.observeHttp({
      url: 'https://www.yuketang.cn/api/v3/lesson/presentation/fetch?presentation_id=presentation-1',
      statusCode: 200,
      body: JSON.stringify({
        data: {
          id: 'presentation-1',
          slides: [
            {
              id: 'slide-1',
              problem: {
                problemId: 'problem-1',
                problemType: 1,
                options: ['One', 'Two'],
              },
            },
          ],
        },
      }),
    });
    observations.length = 0;

    const contents = new FakeContents();
    const observer = new ElectronNetworkObserver(
      contents as never,
      new NetworkRecorder(),
      vi.fn(),
      collector,
      false,
    );
    await observer.start();
    contents.debugger.responseBody = JSON.stringify({ code: 0 });
    contents.debugger.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'answer-1',
      request: {
        method: 'POST',
        url: 'https://www.yuketang.cn/api/v3/lesson/problem/answer',
        postData: JSON.stringify({ problemId: 'problem-1', result: ['B'] }),
      },
    });
    contents.debugger.emit('message', {}, 'Network.responseReceived', {
      requestId: 'answer-1',
      type: 'XHR',
      response: {
        url: 'https://www.yuketang.cn/api/v3/lesson/problem/answer',
        status: 200,
        mimeType: 'application/json',
        headers: {},
      },
    });
    contents.debugger.emit('message', {}, 'Network.loadingFinished', {
      requestId: 'answer-1',
      encodedDataLength: 12,
    });

    await vi.waitFor(() => {
      expect(observations).toContainEqual({
        type: 'message',
        message: {
          op: 'problemanswered',
          problemId: 'problem-1',
          answer: ['B'],
        },
      });
    });
  });
});

class FakeDebugger extends EventEmitter {
  responseBody = '';
  streamResponse?: Promise<{ bufferedData: string }>;
  cacheReads = 0;
  #attached = false;
  #resourceBufferSize = 0;

  isAttached(): boolean {
    return this.#attached;
  }

  attach(): void {
    this.#attached = true;
  }

  detach(): void {
    this.#attached = false;
  }

  async sendCommand(
    method: string,
    params?: { maxResourceBufferSize?: number },
  ): Promise<unknown> {
    if (method === 'Network.enable') {
      this.#resourceBufferSize = params?.maxResourceBufferSize ?? 0;
    }
    if (method === 'Network.streamResourceContent') {
      if (!this.streamResponse) throw new Error('Streaming unavailable');
      return this.streamResponse;
    }
    if (method === 'Network.getResponseBody') {
      this.cacheReads++;
      if (
        Buffer.byteLength(this.responseBody, 'utf8') > this.#resourceBufferSize
      ) {
        throw new Error('Request content was evicted from inspector cache');
      }
      return { body: this.responseBody, base64Encoded: false };
    }
    return {};
  }
}

class FakeContents {
  readonly id = 1;
  readonly debugger = new FakeDebugger();

  isDestroyed(): boolean {
    return false;
  }
}
