import { ok, strictEqual } from "node:assert";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SQSClientLike } from "./index";
import type {
	Message,
	MessageAttributeValue,
	ReceiveMessage,
	ReceiveMessageResult,
	SendMessage,
	SendMessageBatchItem,
	SendMessageBatchResult,
	SendMessageResult,
} from "./schemas";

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
		let q = this.queues.get(arn);
		if (!q) {
			q = {
				msgs: [],
				sent: [],
				deleted: 0,
				seq: 0,
				dedup: new Map(),
				watchers: new Set(),
			};
			this.queues.set(arn, q);
		}
		return q;
	}

	private enter(method: keyof SQSClientLike) {
		if (this.destroyed) throw new Error(DESTROYED);
		const error = this.failures.get(method)?.shift();
		if (error) throw error;
	}

	private notify(q: Queue) {
		for (const watcher of [...q.watchers]) watcher();
	}

	private remove(q: Queue, m: StoredMessage) {
		q.msgs.splice(q.msgs.indexOf(m), 1);
		q.deleted++;
		this.notify(q);
	}

	private enqueue(arn: string, msg: SendMessage): SendMessageResult {
		const q = this.queue(arn);
		const fifo = isFifo(arn);
		if (fifo && !msg.MessageGroupId) throw new Error("MissingParameter");
		q.sent.push(msg);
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
			const hit = q.dedup.get(dedupId);
			if (hit && now - hit.at < DEDUP_WINDOW_MS) {
				return {
					MessageId: hit.MessageId,
					MD5OfMessageBody,
					SequenceNumber: hit.SequenceNumber,
				};
			}
			stored.MessageGroupId = msg.MessageGroupId;
			stored.MessageDeduplicationId = dedupId;
			stored.SequenceNumber = String(++q.seq).padStart(20, "0");
			q.dedup.set(dedupId, {
				at: now,
				MessageId: stored.MessageId,
				SequenceNumber: stored.SequenceNumber,
			});
		} else {
			stored.visibleAt = now + (msg.DelaySeconds ?? 0) * 1000;
		}
		q.msgs.push(stored);
		this.notify(q);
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
			if (!item.Id) item.Id = randomUUID();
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
		q: Queue,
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
			for (const m of q.msgs) {
				if (m.receiptHandle && m.visibleAt > now) blocked.add(m.MessageGroupId);
			}
		}
		const messages: Message[] = [];
		for (const m of q.msgs) {
			if (messages.length >= max) break;
			if (m.visibleAt > now || blocked.has(m.MessageGroupId)) continue;
			m.receiveCount++;
			m.firstReceiveTimestamp ??= now;
			m.receiptHandle = randomBytes(96).toString("base64");
			m.visibleAt =
				now + (req.VisibilityTimeout ?? this.visibilityTimeout) * 1000;
			const message: Message = {
				MessageId: m.MessageId,
				ReceiptHandle: m.receiptHandle,
				MD5OfBody: m.MD5OfBody,
				Body: m.Body,
			};
			const available = {
				ApproximateReceiveCount: m.receiveCount,
				SentTimestamp: m.sentTimestamp,
				ApproximateFirstReceiveTimestamp: m.firstReceiveTimestamp,
				MessageGroupId: m.MessageGroupId,
				MessageDeduplicationId: m.MessageDeduplicationId,
				SequenceNumber: m.SequenceNumber,
			};
			const Attributes: Record<string, string> = {};
			for (const [name, value] of Object.entries(available)) {
				if (value === undefined) continue;
				if (sysNames.includes("All") || sysNames.includes(name)) {
					Attributes[name] = String(value);
				}
			}
			if (Object.keys(Attributes).length) message.Attributes = Attributes;
			const MessageAttributes: Record<string, MessageAttributeValue> = {};
			for (const [name, value] of Object.entries(m.MessageAttributes ?? {})) {
				const wanted = attrNames.some(
					(n) =>
						n === "All" ||
						n === ".*" ||
						n === name ||
						(n.endsWith(".*") && name.startsWith(n.slice(0, -1))),
				);
				if (wanted) MessageAttributes[name] = value;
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
		if (signal?.aborted) return {};
		const q = this.queue(arn);
		const deadline = Date.now() + wait * 1000;
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (result: ReceiveMessageResult) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
				q.watchers.delete(attempt);
				this.pending.delete(cancel);
				resolve(result);
			};
			const cancel = () => finish({});
			const attempt = () => {
				clearTimeout(timer);
				const Messages = this.take(arn, q, req);
				if (Messages.length) return finish({ Messages });
				const now = Date.now();
				if (now >= deadline) return finish({});
				let next = deadline;
				for (const m of q.msgs) {
					if (m.visibleAt > now && m.visibleAt < next) next = m.visibleAt;
				}
				timer = setTimeout(attempt, next - now);
			};
			signal?.addEventListener("abort", cancel, { once: true });
			q.watchers.add(attempt);
			this.pending.add(cancel);
			attempt();
		});
	}

	private find(q: Queue, receiptHandle: string) {
		return q.msgs.find((m) => m.receiptHandle === receiptHandle);
	}

	async deleteMessage(arn: string, receiptHandle: string) {
		this.enter("deleteMessage");
		const q = this.queue(arn);
		const m = this.find(q, receiptHandle);
		if (!m) throw new Error("ReceiptHandleIsInvalid");
		this.remove(q, m);
		return true;
	}

	async deleteMessageBatch(arn: string, receiptHandles: string[]) {
		this.enter("deleteMessageBatch");
		if (!Array.isArray(receiptHandles)) {
			throw new Error("receiptHandles must be an array");
		}
		const q = this.queue(arn);
		for (const handle of receiptHandles) {
			const m = this.find(q, handle);
			if (m) this.remove(q, m);
		}
		return true;
	}

	private setVisibility(q: Queue, receiptHandle: string, seconds: number) {
		const m = this.find(q, receiptHandle);
		if (!m) return false;
		m.visibleAt = Date.now() + seconds * 1000;
		this.notify(q);
		return true;
	}

	async changeMessageVisibility(
		arn: string,
		receiptHandle: string,
		visibilityTimeout: number,
	) {
		this.enter("changeMessageVisibility");
		if (
			!this.setVisibility(this.queue(arn), receiptHandle, visibilityTimeout)
		) {
			throw new Error("ReceiptHandleIsInvalid");
		}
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
			receiptHandles.some((rh) => typeof rh === "string") &&
			typeof visibilityTimeout !== "number"
		) {
			throw new Error(
				"visibilityTimeout must be provided when receiptHandles is an array of strings",
			);
		}
		const q = this.queue(arn);
		for (const rh of receiptHandles) {
			if (typeof rh === "string") {
				this.setVisibility(q, rh, visibilityTimeout as number);
			} else {
				this.setVisibility(q, rh.receiptHandle, rh.visibilityTimeout);
			}
		}
		return true;
	}

	async destroy(): Promise<boolean[]> {
		this.destroyed = true;
		for (const cancel of [...this.pending]) cancel();
		return [];
	}

	// --- test helpers ---

	sent(arn: string): SendMessage[] {
		return [...this.queue(arn).sent];
	}

	/** Messages still in the queue (not deleted), visible and in-flight. */
	messages(arn: string): StoredMessage[] {
		return this.queue(arn).msgs.map((m) => ({ ...m }));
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
		for (const [name, q] of queues) {
			strictEqual(
				q.sent.length,
				0,
				`expected nothing sent to ${name}, got ${q.sent.length}`,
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
		const q = this.queue(arn);
		return new Promise((resolve, reject) => {
			if (!q.msgs.length) return resolve();
			const done = () => {
				clearTimeout(timer);
				q.watchers.delete(check);
				this.pending.delete(cancel);
			};
			const check = () => {
				if (q.msgs.length) return;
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
			q.watchers.add(check);
			this.pending.add(cancel);
		});
	}

	/** The next call to `method` rejects with `error` without touching state. */
	failNext(method: keyof SQSClientLike, error: Error) {
		const errors = this.failures.get(method) ?? [];
		errors.push(error);
		this.failures.set(method, errors);
	}
}
