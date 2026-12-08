// The chat panel (DESIGN §15). Text only: the server refuses anything
// else (src/ai/gate.ts), so there is no attachment input. Assistant text
// is rendered with SafeMarkdown (§17); user text and tool input and output
// are plain React text. No tool needs approval in chat (§16.5), so there
// is no approval card here; release approval arrives in Milestone 4.
import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import {
  Badge,
  Button,
  Empty,
  InputArea,
  Surface,
  Text
} from "@cloudflare/kumo";
import {
  BrainIcon,
  CaretDownIcon,
  ChatCircleDotsIcon,
  GearIcon,
  InfoIcon,
  PaperPlaneRightIcon,
  StopIcon,
  TrashIcon,
  XCircleIcon
} from "@phosphor-icons/react";
import { CHAT_MESSAGE_MAX_CHARS } from "../config/limits";
import type { AgentChatBudget } from "../agent/state";
import { BUDGET_REPLY } from "../core/budget";
import {
  TOOL_CALL_ANSWER_MESSAGE,
  UNFINISHED_ANSWER_MESSAGE,
  isToolCallAnswer,
  isUnfinishedAnswer
} from "./answer-guard";
import { messageTime } from "./format";
import { sampleCaveat, sampleHostnamesIn } from "./sample-caveat";
import { SafeMarkdown } from "./safe-markdown";
import { toolSummary } from "./tool-summary";

type Agent = Parameters<typeof useAgentChat>[0]["agent"];

const SUGGESTIONS = [
  "Which hostnames should we release, and why?",
  "Summarize the latest sweep",
  "What can you do?"
];

function ToolIO({ label, value }: { label: string; value: unknown }) {
  if (value === undefined || value === null) return null;
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return null;
  return (
    <div className="mt-1">
      <Text size="xs" variant="secondary" bold>
        {label}
      </Text>
      <pre className="mt-0.5 font-mono text-xs text-kumo-subtle whitespace-pre-wrap overflow-auto max-h-64">
        {text}
      </pre>
    </div>
  );
}

function ToolPartView({ part }: { part: UIMessage["parts"][number] }) {
  if (!isToolUIPart(part)) return null;
  const toolName = getToolName(part);

  if (part.state === "output-available") {
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line">
          <div className="flex items-center gap-2">
            <GearIcon size={14} className="text-kumo-inactive" />
            <Text size="xs" variant="secondary" bold>
              {toolName}
            </Text>
            <Text size="xs" variant="secondary">
              {toolSummary(toolName, part.input, part.output)}
            </Text>
          </div>
          <details className="mt-1">
            <summary className="cursor-pointer text-xs text-kumo-subtle select-none">
              Details
            </summary>
            <ToolIO label="Input" value={part.input} />
            <ToolIO label="Output" value={part.output} />
          </details>
        </Surface>
      </div>
    );
  }

  if (part.state === "output-error") {
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring-2 ring-kumo-danger">
          <div className="flex items-center gap-2 mb-1">
            <XCircleIcon size={14} className="text-kumo-danger" />
            <Text size="xs" variant="secondary" bold>
              {toolName}
            </Text>
            <Badge variant="destructive">Error</Badge>
          </div>
          <div className="font-mono">
            <Text size="xs" variant="secondary">
              {part.errorText || "Tool call failed"}
            </Text>
          </div>
        </Surface>
      </div>
    );
  }

  if (part.state === "input-available" || part.state === "input-streaming") {
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line">
          <div className="flex items-center gap-2">
            <GearIcon size={14} className="text-kumo-inactive animate-spin" />
            <Text size="xs" variant="secondary">
              Running {toolName}...
            </Text>
          </div>
          <ToolIO label="Input" value={part.input} />
        </Surface>
      </div>
    );
  }

  return null;
}

/**
 * A fixed line under an answer that names a sample hostname, whatever the
 * model said (src/ui/sample-caveat.ts). No title attribute: the e2e test
 * counts titled spans as message times.
 */
function SampleCaveat({
  message,
  sampleHostnames
}: {
  message: UIMessage;
  sampleHostnames: readonly string[];
}) {
  if (message.role !== "assistant") return null;
  const text = message.parts
    // Text the answer guard replaces is not shown, so it is not checked.
    .map((p) => (p.type === "text" && !isToolCallAnswer(p.text) ? p.text : ""))
    .join("\n");
  const caveat = sampleCaveat(sampleHostnamesIn(text, sampleHostnames));
  if (caveat === null) return null;
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] flex items-start gap-1.5 text-xs text-kumo-subtle">
        <InfoIcon size={14} className="mt-px shrink-0 text-kumo-brand" />
        <span>{caveat}</span>
      </div>
    </div>
  );
}

/** When the server stamped a message; nothing for an unstamped one. */
function MessageTime({
  metadata,
  now,
  alignEnd
}: {
  metadata: unknown;
  now: number;
  alignEnd: boolean;
}) {
  const time = messageTime(metadata, now);
  if (time === null) return null;
  return (
    <div className={alignEnd ? "text-right" : "text-left"}>
      <span className="text-xs text-kumo-subtle" title={time.title}>
        {time.label}
      </span>
    </div>
  );
}

export function ChatPanel({
  agent,
  connected,
  now,
  sampleHostnames,
  chatBudget
}: {
  agent: Agent;
  connected: boolean;
  /** For each message's "5 min ago" (useNow). */
  now: number;
  /** Sample rows' hostnames, for the caveat under answers naming them. */
  sampleHostnames: readonly string[];
  /** The global daily AI budget as the agent last saw it. */
  chatBudget: AgentChatBudget | null;
}) {
  const budgetSpent =
    chatBudget !== null && chatBudget.exhausted && now < chatBudget.resets_at;
  const [input, setInput] = useState("");
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const { messages, sendMessage, clearHistory, stop, status, error } =
    useAgentChat({
      agent,
      experimental_throttle: 100
    });

  const isStreaming = status === "streaming" || status === "submitted";

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    if (!isStreaming && textareaRef.current) textareaRef.current.focus();
  }, [isStreaming]);

  const sendText = useCallback(
    (text: string) => {
      sendMessage({ role: "user", parts: [{ type: "text", text }] });
    },
    [sendMessage]
  );

  const send = useCallback(() => {
    const text = input.trim();
    if (!text || isStreaming) return;
    setInput("");
    sendText(text);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }, [input, isStreaming, sendText]);

  return (
    <div className="flex flex-col h-full min-h-0 bg-kumo-elevated">
      <div className="flex items-center justify-between px-4 py-3 border-b border-kumo-line bg-kumo-base">
        <Text size="sm" bold>
          Chat
        </Text>
        <Button
          variant="secondary"
          size="sm"
          icon={<TrashIcon size={14} />}
          onClick={clearHistory}
        >
          Clear
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="px-4 py-5 space-y-5">
          {messages.length === 0 && (
            <Empty
              icon={<ChatCircleDotsIcon size={32} />}
              title="Ask about your hostnames"
              contents={
                <div className="flex flex-wrap justify-center gap-2">
                  {SUGGESTIONS.map((prompt) => (
                    <Button
                      key={prompt}
                      variant="outline"
                      size="sm"
                      disabled={isStreaming || !connected}
                      onClick={() => sendText(prompt)}
                    >
                      {prompt}
                    </Button>
                  ))}
                </div>
              }
            />
          )}

          {messages.map((message: UIMessage, index: number) => {
            const isUser = message.role === "user";
            const isLastAssistant =
              message.role === "assistant" && index === messages.length - 1;

            return (
              <div key={message.id} className="space-y-2">
                {message.parts.map((part, i) => {
                  const key = `${message.id}-${i}`;

                  if (isToolUIPart(part)) {
                    return <ToolPartView key={key} part={part} />;
                  }

                  if (part.type === "reasoning") {
                    if (!part.text.trim()) return null;
                    const isDone = part.state === "done" || !isStreaming;
                    return (
                      <div key={key} className="flex justify-start">
                        <details className="max-w-[85%] w-full" open={!isDone}>
                          <summary className="flex items-center gap-2 cursor-pointer px-3 py-2 rounded-lg bg-purple-500/10 border border-purple-500/20 text-sm select-none">
                            <BrainIcon size={14} className="text-purple-400" />
                            <span className="font-medium text-kumo-default">
                              Reasoning
                            </span>
                            <CaretDownIcon
                              size={14}
                              className="ml-auto text-kumo-inactive"
                            />
                          </summary>
                          <pre className="mt-2 px-3 py-2 rounded-lg bg-kumo-control text-xs text-kumo-default whitespace-pre-wrap overflow-auto max-h-64">
                            {part.text}
                          </pre>
                        </details>
                      </div>
                    );
                  }

                  if (part.type === "text") {
                    if (!part.text) return null;
                    if (isUser) {
                      return (
                        <div key={key} className="flex justify-end">
                          <div className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-br-md bg-kumo-contrast text-kumo-inverse leading-relaxed whitespace-pre-wrap">
                            {part.text}
                          </div>
                        </div>
                      );
                    }
                    // A finished answer that is only a written-out tool call
                    // (src/ui/answer-guard.ts).
                    const streamingThis = isLastAssistant && isStreaming;
                    if (!streamingThis && isToolCallAnswer(part.text)) {
                      return (
                        <div key={key} className="flex justify-start">
                          <div className="max-w-[85%] rounded-2xl rounded-bl-md bg-kumo-base px-3 py-2 text-sm text-kumo-subtle italic">
                            {TOOL_CALL_ANSWER_MESSAGE}
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div key={key} className="flex justify-start">
                        <div className="max-w-[85%] rounded-2xl rounded-bl-md bg-kumo-base text-kumo-default leading-relaxed">
                          {/* §17: sanitized markdown, https links only, no images. */}
                          <SafeMarkdown
                            className="sd-theme rounded-2xl rounded-bl-md p-3"
                            isAnimating={isLastAssistant && isStreaming}
                            text={part.text}
                          />
                        </div>
                      </div>
                    );
                  }

                  return null;
                })}
                {/* A finished turn with no answer text, e.g. one that hit
                    the step limit (src/ui/answer-guard.ts). */}
                {message.role === "assistant" &&
                  !(isLastAssistant && isStreaming) &&
                  isUnfinishedAnswer(message.parts) && (
                    <div className="flex justify-start">
                      <div className="max-w-[85%] rounded-2xl rounded-bl-md bg-kumo-base px-3 py-2 text-sm text-kumo-subtle italic">
                        {UNFINISHED_ANSWER_MESSAGE}
                      </div>
                    </div>
                  )}
                <SampleCaveat
                  message={message}
                  sampleHostnames={sampleHostnames}
                />
                <MessageTime
                  metadata={message.metadata}
                  now={now}
                  alignEnd={isUser}
                />
              </div>
            );
          })}

          <div ref={messagesEndRef} />
        </div>
      </div>

      <div className="border-t border-kumo-line bg-kumo-base">
        {/* A refused message (src/ai/gate.ts) or a failed turn arrives as an error. */}
        {error && !isStreaming && (
          <div className="px-4 pt-3">
            <Text size="xs" variant="secondary">
              {error.message || "The message could not be sent."}
            </Text>
          </div>
        )}
        {budgetSpent && (
          <output className="block px-4 pt-3">
            <Text size="xs" variant="secondary">
              {BUDGET_REPLY}
            </Text>
          </output>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
          className="px-4 py-3"
        >
          <div className="flex items-end gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 shadow-sm focus-within:ring-2 focus-within:ring-kumo-ring focus-within:border-transparent transition-shadow">
            <InputArea
              ref={textareaRef}
              value={input}
              onValueChange={setInput}
              maxLength={CHAT_MESSAGE_MAX_CHARS}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              onInput={(e) => {
                const el = e.currentTarget;
                el.style.height = "auto";
                el.style.height = `${el.scrollHeight}px`;
              }}
              placeholder="Ask about a hostname..."
              disabled={!connected || isStreaming}
              rows={1}
              className="flex-1 ring-0! focus:ring-0! shadow-none! bg-transparent! outline-none! resize-none max-h-40"
            />
            {isStreaming ? (
              <Button
                type="button"
                variant="secondary"
                shape="square"
                aria-label="Stop generation"
                icon={<StopIcon size={18} />}
                onClick={stop}
                className="mb-0.5"
              />
            ) : (
              <Button
                type="submit"
                variant="primary"
                shape="square"
                aria-label="Send message"
                disabled={!input.trim() || !connected}
                icon={<PaperPlaneRightIcon size={18} />}
                className="mb-0.5"
              />
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
