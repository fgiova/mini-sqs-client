import { ok, strictEqual } from "node:assert";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SQSClientLike } from "./index.ts";
import type {
	Message,
	MessageAttributeValue,
	ReceiveMessage,
	ReceiveMessageResult,
	SendMessage,
	SendMessageBatchItem,
	SendMessageBatchResult,
	SendMessageResult,
} from "./schemas.ts";

// ponytail: no per-message DelaySeconds on FIFO, DLQ/redrive, retention,
// region check on the ARN, MD5OfMessageAttributes, reset() (use a new instance).

const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const DESTROYED = "FakeSQSClient destroyed";

export interface StoredMessage {
	MessageId: string;
	Body: string;
	MD5OfBody: string;
	MessageAttributes?: Record<string, MessageAttributeValue>;
	receiveCount: number;
	sentTimestamp: number;
	firstReceiveTimestamp?: number;
	visibleAt: number;
	receiptHandle?: string;
	MessageGroupId?: string;
	MessageDeduplicationId?: string;
	SequenceNumber?: string;
}

interface Queue {
	msgs: StoredMessage[];
	sent: SendMessage[];
	deleted: number;
	seq: number;
	dedup: Map<string, { at: number; MessageId: string; SequenceNumber: string }>;
	// every receipt handle ever issued: SQS accepts stale handles, not unknown ones
	handles: Map<string, StoredMessage>;
	// called on every queue change: send, delete, visibility change
	watchers: Set<() => void>;
}

const hash = (algo: string, data: string) =>
	createHash(algo).update(data).digest("hex");
const isFifo = (arn: string) => arn.endsWith(".fifo");

export class FakeSQSClient implements SQSClientLike {
	private readonly visibilityTimeout: number;
	private readonly queues = new Map<string, Queue>();
	private readonly failures = new Map<string, Error[]>();
	// cancel callbacks of waiting receives / drains, run by destroy()
	private readonly pending = new Set<() => void>();
	private destroyed = false;

	constructor({ visibilityTimeout = 30 }: { visibilityTimeout?: number } = {}) {
		this.visibilityTimeout = visibilityTimeout;
	}

	private queue(arn: string) {
		const queue = this.queues.get(arn);

		if (queue) {
			return queue;
		}

		const newQueue: Queue = {
			msgs: [],
			sent: [],
			deleted: 0,
			seq: 0,
			dedup: new Map(),
			handles: new Map(),
			watchers: new Set(),
		};

		this.queues.set(arn, newQueue);

		return newQueue;
	}

	private enter(method: keyof SQSClientLike) {
		if (this.destroyed) {
			throw new Error(DESTROYED);
		}

		const error = this.failures.get(method)?.shift();

		if (error) {
			throw error;
		}
	}

	private notify(queue: Queue) {
		for (const watcher of [...queue.watchers]) {
			watcher();
		}
	}

	private remove(queue: Queue, message: StoredMessage) {
		queue.msgs.splice(queue.msgs.indexOf(message), 1);
		queue.deleted++;

		this.notify(queue);
	}

	private enqueue(arn: string, input: SendMessage): SendMessageResult {
		const msg = structuredClone(input);
		const queue = this.queue(arn);
		const fifo = isFifo(arn);

		if (fifo && !msg.MessageGroupId) {
			throw new Error("MissingParameter");
		}

		queue.sent.push(msg);

		const now = Date.now();
		const MD5OfMessageBody = hash("md5", msg.MessageBody);
		const stored: StoredMessage = {
			MessageId: randomUUID(),
			Body: msg.MessageBody,
			MD5OfBody: MD5OfMessageBody,
			MessageAttributes: msg.MessageAttributes,
			receiveCount: 0,
			sentTimestamp: now,
			visibleAt: now,
		};

		if (fifo) {
			const dedupId =
				msg.MessageDeduplicationId ?? hash("sha256", msg.MessageBody);
			const hit = queue.dedup.get(dedupId);

			if (hit && now - hit.at < DEDUP_WINDOW_MS) {
				return {
					MessageId: hit.MessageId,
					MD5OfMessageBody,
					SequenceNumber: hit.SequenceNumber,
				};
			}

			stored.MessageGroupId = msg.MessageGroupId;
			stored.MessageDeduplicationId = dedupId;
			stored.SequenceNumber = String(++queue.seq).padStart(20, "0");

			queue.dedup.set(dedupId, {
				at: now,
				MessageId: stored.MessageId,
				SequenceNumber: stored.SequenceNumber,
			});
		} else {
			stored.visibleAt = now + (msg.DelaySeconds ?? 0) * 1000;
		}

		queue.msgs.push(stored);
		this.notify(queue);

		return {
			MessageId: stored.MessageId,
			MD5OfMessageBody,
			...(fifo && { SequenceNumber: stored.SequenceNumber }),
		};
	}

	async sendMessage(arn: string, message: SendMessage) {
		this.enter("sendMessage");
		return this.enqueue(arn, message);
	}

	async sendMessageBatch(arn: string, messages: SendMessageBatchItem[]) {
		this.enter("sendMessageBatch");

		if (!Array.isArray(messages)) {
			throw new Error("messages must be an array");
		}

		const result = {} as SendMessageBatchResult;

		for (const item of messages) {
			if (!item.Id) {
				item.Id = randomUUID();
			}

			try {
				const { MessageId, MD5OfMessageBody, SequenceNumber } = this.enqueue(
					arn,
					item,
				);
				result.Successful ??= [];
				result.Successful.push({
					Id: item.Id,
					MessageId,
					MD5OfMessageBody,
					...(SequenceNumber && { SequenceNumber }),
				});
			} catch (e) {
				result.Failed ??= [];
				result.Failed.push({
					Id: item.Id,
					SenderFault: true,
					Code: (e as Error).message,
					Message: "The request must contain the parameter MessageGroupId.",
				});
			}
		}

		return result;
	}

	private take(
		arn: string,
		queue: Queue,
		req: ReceiveMessage & { MessageSystemAttributeNames?: string[] },
	) {
		const now = Date.now();
		const max = Math.min(Math.max(req.MaxNumberOfMessages ?? 1, 1), 10);
		const sysNames = [
			...(req.AttributeNames ?? []),
			...(req.MessageSystemAttributeNames ?? []),
		];
		const attrNames = req.MessageAttributeNames ?? [];
		const blocked = new Set<string | undefined>();

		if (isFifo(arn)) {
			for (const message of queue.msgs) {
				if (message.receiptHandle && message.visibleAt > now) {
					blocked.add(message.MessageGroupId);
				}
			}
		}

		const messages: Message[] = [];

		for (const rawMessage of queue.msgs) {
			if (messages.length >= max) {
				break;
			}

			if (
				rawMessage.visibleAt > now ||
				blocked.has(rawMessage.MessageGroupId)
			) {
				continue;
			}

			rawMessage.receiveCount++;
			rawMessage.firstReceiveTimestamp ??= now;
			rawMessage.receiptHandle = randomBytes(96).toString("base64");
			queue.handles.set(rawMessage.receiptHandle, rawMessage);
			rawMessage.visibleAt =
				now + (req.VisibilityTimeout ?? this.visibilityTimeout) * 1000;

			const message: Message = {
				MessageId: rawMessage.MessageId,
				ReceiptHandle: rawMessage.receiptHandle,
				MD5OfBody: rawMessage.MD5OfBody,
				Body: rawMessage.Body,
			};

			const available = {
				ApproximateReceiveCount: rawMessage.receiveCount,
				SentTimestamp: rawMessage.sentTimestamp,
				ApproximateFirstReceiveTimestamp: rawMessage.firstReceiveTimestamp,
				MessageGroupId: rawMessage.MessageGroupId,
				MessageDeduplicationId: rawMessage.MessageDeduplicationId,
				SequenceNumber: rawMessage.SequenceNumber,
			};
			const Attributes: Record<string, string> = {};

			for (const [name, value] of Object.entries(available)) {
				if (value === undefined) {
					continue;
				}

				if (sysNames.includes("All") || sysNames.includes(name)) {
					Attributes[name] = String(value);
				}
			}

			if (Object.keys(Attributes).length) {
				message.Attributes = Attributes;
			}

			const MessageAttributes: Record<string, MessageAttributeValue> = {};

			for (const [name, value] of Object.entries(
				rawMessage.MessageAttributes ?? {},
			)) {
				const wanted = attrNames.some(
					(requested) =>
						requested === "All" ||
						requested === ".*" ||
						requested === name ||
						(requested.endsWith(".*") &&
							name.startsWith(requested.slice(0, -1))),
				);

				if (wanted) {
					MessageAttributes[name] = structuredClone(value);
				}
			}

			if (Object.keys(MessageAttributes).length) {
				message.MessageAttributes = MessageAttributes;
			}

			messages.push(message);
		}

		return messages;
	}

	async receiveMessage(
		arn: string,
		req: ReceiveMessage & { MessageSystemAttributeNames?: string[] },
		options?: { signal?: AbortSignal },
	): Promise<ReceiveMessageResult> {
		this.enter("receiveMessage");

		const signal = options?.signal;
		const wait =
			Number(req.WaitTimeSeconds) > 20 || !req.WaitTimeSeconds
				? 20
				: req.WaitTimeSeconds;

		req.WaitTimeSeconds = wait;

		if (signal?.aborted) {
			return {};
		}

		const queue = this.queue(arn);
		const deadline = Date.now() + wait * 1000;

		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;

			const finish = (result: ReceiveMessageResult) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
				queue.watchers.delete(attempt);
				this.pending.delete(cancel);
				resolve(result);
			};

			const cancel = () => finish({});

			const attempt = () => {
				clearTimeout(timer);

				const Messages = this.take(arn, queue, req);
				const now = Date.now();

				if (Messages.length) {
					return finish({ Messages });
				}

				if (now >= deadline) {
					return finish({});
				}

				let next = deadline;

				for (const message of queue.msgs) {
					if (message.visibleAt > now && message.visibleAt < next) {
						next = message.visibleAt;
					}
				}

				timer = setTimeout(attempt, next - now);
			};

			signal?.addEventListener("abort", cancel, { once: true });
			queue.watchers.add(attempt);
			this.pending.add(cancel);

			attempt();
		});
	}

	/** The message a handle was issued for, if it is still in the queue. */
	private find(queue: Queue, receiptHandle: string) {
		const message = queue.handles.get(receiptHandle);

		if (!message || !queue.msgs.includes(message)) {
			return undefined;
		}

		return message;
	}

	private assertIssued(queue: Queue, receiptHandle: string) {
		if (!queue.handles.has(receiptHandle)) {
			throw new Error("ReceiptHandleIsInvalid");
		}
	}

	async deleteMessage(arn: string, receiptHandle: string) {
		this.enter("deleteMessage");

		const queue = this.queue(arn);

		this.assertIssued(queue, receiptHandle);

		const message = this.find(queue, receiptHandle);

		if (message) {
			this.remove(queue, message);
		}

		return true;
	}

	async deleteMessageBatch(arn: string, receiptHandles: string[]) {
		this.enter("deleteMessageBatch");

		if (!Array.isArray(receiptHandles)) {
			throw new Error("receiptHandles must be an array");
		}

		const queue = this.queue(arn);

		for (const receiptHandle of receiptHandles) {
			const message = this.find(queue, receiptHandle);

			if (message) {
				this.remove(queue, message);
			}
		}

		return true;
	}

	private setVisibility(queue: Queue, receiptHandle: string, seconds: number) {
		const message = this.find(queue, receiptHandle);

		if (!message) {
			return;
		}

		message.visibleAt = Date.now() + seconds * 1000;
		this.notify(queue);
	}

	async changeMessageVisibility(
		arn: string,
		receiptHandle: string,
		visibilityTimeout: number,
	) {
		this.enter("changeMessageVisibility");

		const queue = this.queue(arn);

		this.assertIssued(queue, receiptHandle);

		if (!this.find(queue, receiptHandle)) {
			throw new Error("InvalidParameterValue");
		}

		this.setVisibility(queue, receiptHandle, visibilityTimeout);

		return true;
	}

	async changeMessageVisibilityBatch(
		arn: string,
		receiptHandles: { receiptHandle: string; visibilityTimeout: number }[],
	): Promise<boolean>;
	async changeMessageVisibilityBatch(
		arn: string,
		receiptHandles: string[],
		visibilityTimeout: number,
	): Promise<boolean>;
	async changeMessageVisibilityBatch(
		arn: string,
		receiptHandles:
			| string[]
			| { receiptHandle: string; visibilityTimeout: number }[],
		visibilityTimeout?: number,
	) {
		this.enter("changeMessageVisibilityBatch");

		if (!Array.isArray(receiptHandles)) {
			throw new Error("receiptHandles must be an array");
		}

		if (
			receiptHandles.some((entry) => typeof entry === "string") &&
			typeof visibilityTimeout !== "number"
		) {
			throw new Error(
				"visibilityTimeout must be provided when receiptHandles is an array of strings",
			);
		}

		const queue = this.queue(arn);

		for (const entry of receiptHandles) {
			if (typeof entry === "string") {
				this.setVisibility(queue, entry, visibilityTimeout as number);
			} else {
				this.setVisibility(queue, entry.receiptHandle, entry.visibilityTimeout);
			}
		}

		return true;
	}

	async destroy(): Promise<boolean[]> {
		this.destroyed = true;

		for (const cancel of [...this.pending]) {
			cancel();
		}

		return [];
	}

	// --- test helpers ---

	sent(arn: string): SendMessage[] {
		return [...this.queue(arn).sent];
	}

	/** Messages still in the queue (not deleted), visible and in-flight. */
	messages(arn: string): StoredMessage[] {
		return this.queue(arn).msgs.map((message) => structuredClone(message));
	}

	assertSent(arn: string, predicate?: (message: SendMessage) => boolean) {
		const sent = this.sent(arn);

		ok(
			predicate ? sent.some(predicate) : sent.length > 0,
			`expected a message${predicate ? " matching predicate" : ""} sent to ${arn}; sent: ${JSON.stringify(sent)}`,
		);
	}

	assertSentTimes(arn: string, n: number) {
		const count = this.queue(arn).sent.length;

		strictEqual(
			count,
			n,
			`expected ${n} messages sent to ${arn}, got ${count}`,
		);
	}

	assertNothingSent(arn?: string) {
		const queues = arn ? [[arn, this.queue(arn)] as const] : [...this.queues];

		for (const [name, queue] of queues) {
			strictEqual(
				queue.sent.length,
				0,
				`expected nothing sent to ${name}, got ${queue.sent.length}`,
			);
		}
	}

	assertDeleted(arn: string, n?: number) {
		const { deleted } = this.queue(arn);

		if (n === undefined) {
			ok(deleted >= 1, `expected at least one message deleted from ${arn}`);
		} else {
			strictEqual(
				deleted,
				n,
				`expected ${n} deletes on ${arn}, got ${deleted}`,
			);
		}
	}

	waitUntilDrained(
		arn: string,
		{ timeout = 5000 }: { timeout?: number } = {},
	): Promise<void> {
		if (this.destroyed) {
			return Promise.reject(new Error(DESTROYED));
		}

		const queue = this.queue(arn);

		return new Promise((resolve, reject) => {
			if (!queue.msgs.length) {
				return resolve();
			}

			const done = () => {
				clearTimeout(timer);
				queue.watchers.delete(check);
				this.pending.delete(cancel);
			};

			const check = () => {
				if (queue.msgs.length) {
					return;
				}

				done();

				resolve();
			};

			const cancel = () => {
				done();
				reject(new Error(DESTROYED));
			};

			const timer = setTimeout(() => {
				done();
				reject(new Error(`${arn} not drained within ${timeout}ms`));
			}, timeout);

			queue.watchers.add(check);
			this.pending.add(cancel);
		});
	}

	/** The next call to `method` rejects with `error` without touching state. */
	failNext(method: Exclude<keyof SQSClientLike, "destroy">, error: Error) {
		const errors = this.failures.get(method) ?? [];

		errors.push(error);
		this.failures.set(method, errors);
	}
}
