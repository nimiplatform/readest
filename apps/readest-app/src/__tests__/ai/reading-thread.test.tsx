// @vitest-environment happy-dom
import {
  AssistantRuntimeProvider,
  useLocalRuntime,
  type ChatModelAdapter,
} from '@assistant-ui/react';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Thread } from '@/components/assistant/Thread';

const model: ChatModelAdapter = {
  run: async () => ({ content: [{ type: 'text', text: 'A reply' }] }),
};

function SavedConversation() {
  const runtime = useLocalRuntime(model, {
    adapters: { history: { load: async () => ({ messages: [] }), append: async () => {} } },
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread hasActiveConversation />
    </AssistantRuntimeProvider>
  );
}

it('shows a working composer when the reader reopens a saved, empty conversation', async () => {
  render(<SavedConversation />);
  expect(
    (await screen.findByPlaceholderText<HTMLTextAreaElement>('Ask about this book...')).disabled,
  ).toBe(false);
});
