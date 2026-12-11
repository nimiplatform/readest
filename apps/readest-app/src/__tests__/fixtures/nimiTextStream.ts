import {
  createNimiLocalAppAIConsumptionClient,
  type NimiLocalAppTextTurnInput,
} from '@nimiplatform/sdk/app';
import { createNimiLocalAppVercelLanguageModel } from '@nimiplatform/sdk-adapter-vercel-ai';

export function nimiTextStream() {
  let controller!: ReadableStreamDefaultController<unknown>;
  const source = new ReadableStream<unknown>({
    start(value) {
      controller = value;
    },
  });
  const reader = source.getReader();
  let closed = false;
  let sequence = 0;
  const inputs: NimiLocalAppTextTurnInput[] = [];
  const end = () => {
    if (!closed) {
      closed = true;
      controller.close();
    }
  };
  const event = (payload: object) =>
    controller.enqueue({ sequence: String(++sequence), traceId: 'trace', ...payload });
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected fixture operation');
  };
  const ai = createNimiLocalAppAIConsumptionClient({
    text: {
      streamTurn: async (input) => {
        inputs.push(input);
        return {
          events: (async function* () {
            while (true) {
              const next = await reader.read();
              if (next.done) return;
              yield next.value;
            }
          })(),
          cancel: async () => end(),
        };
      },
    },
    scenario: { execute: unused },
    scenarioJobs: { submit: unused, get: unused, subscribe: unused, cancel: unused },
    artifacts: { read: unused, upload: unused, uploadStream: unused },
    voiceAssets: { list: unused, delete: unused },
  });
  return {
    model: createNimiLocalAppVercelLanguageModel({ ai }),
    inputs,
    send(text: string) {
      event({ type: 'delta', itemIndex: 0, text });
    },
    finish() {
      if (!closed) {
        event({ type: 'completed', finishReason: 'stop' });
        end();
      }
    },
    cut: end,
    fail(message: string) {
      if (!closed) {
        closed = true;
        controller.error(new Error(message));
      }
    },
  };
}
