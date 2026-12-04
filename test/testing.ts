import { AssertionError } from "node:assert";
import { test } from "tap";
import type {
	MessageAttributeValue,
	SendMessage,
	SendMessageBatchItem,
	SQSClientLike,
} from "../src/index.ts";
import { FakeSQSClient } from "../src/testing.ts";

const arn = "arn:aws:sqs:eu-central-1:000000000000:test";
const fifo = "arn:aws:sqs:eu-central-1:000000000000:test.fifo";

// receive request helper: loose typing on purpose (extra fields are tested)
const rx = (
	c: FakeSQSClient,
	queue: string,
	req: Record<string, unknown> = {},
	signal?: AbortSignal,
) => c.receiveMessage(queue, req as never, signal ? { signal } : undefined);

// receive that gives up quickly: resolves `{}` when nothing is available
const rxNow = (
	c: FakeSQSClient,
	queue: string,
	req: Record<string, unknown> = {},
) => {
	const ac = new AbortController();
	const p = rx(c, queue, req, ac.signal);
	setTimeout(() => ac.abort(), 30);
	return p;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("FakeSQSClient", async (t) => {
	await t.test("type-level: assignable to SQSClientLike", async (t) => {
		const c: SQSClientLike = new FakeSQSClient();
		t.ok(c);
		await c.destroy();
	});

	await t.test("send / receive / delete round-trip", async (t) => {
		const c = new FakeSQSClient();
		const sent = await c.sendMessage(arn, { MessageBody: "hello" });
		t.match(sent, { MessageId: /./, MD5OfMessageBody: /^[0-9a-f]{32}$/ });
		t.notOk("SequenceNumber" in sent);
		const res = await rx(c, arn, { WaitTimeSeconds: 1 });
		t.equal(res.Messages?.length, 1);
		const [m] = res.Messages ?? [];
		t.equal(m.Body, "hello");
		t.equal(m.MessageId, sent.MessageId);
		t.equal(m.MD5OfBody, sent.MD5OfMessageBody);
		t.ok(m.ReceiptHandle);
		t.notOk(m.Attributes);
		t.notOk(m.MessageAttributes);
		t.equal(await c.deleteMessage(arn, m.ReceiptHandle ?? ""), true);
		t.equal(c.messages(arn).length, 0);
		await c.destroy();
	});

	await t.test("empty queue gives {} after WaitTimeSeconds", async (t) => {
		const c = new FakeSQSClient();
		const start = Date.now();
		const res = await rx(c, arn, { WaitTimeSeconds: 1 });
		t.same(res, {});
		t.ok(Date.now() - start >= 950);
		await c.destroy();
	});

	await t.test("MaxNumberOfMessages default 1, cap 10, min 1", async (t) => {
		const c = new FakeSQSClient();
		for (let i = 0; i < 12; i++) {
			await c.sendMessage(arn, { MessageBody: `m${i}` });
		}
		t.equal((await rx(c, arn)).Messages?.length, 1);
		t.equal(
			(await rx(c, arn, { MaxNumberOfMessages: 50 })).Messages?.length,
			10,
		);
		t.equal((await rx(c, arn, { MaxNumberOfMessages: 0 })).Messages?.length, 1);
		await c.destroy();
	});

	await t.test("visibility", async (t) => {
		await t.test(
			"invisible after receive, reappears after timeout",
			async (t) => {
				const c = new FakeSQSClient();
				await c.sendMessage(arn, { MessageBody: "a" });
				const first = await rx(c, arn, { VisibilityTimeout: 0.3 });
				t.equal(first.Messages?.length, 1);
				t.same(await rxNow(c, arn), {});
				// blocks the timer until the visibility expires
				const again = await rx(c, arn, { WaitTimeSeconds: 2 });
				t.equal(again.Messages?.length, 1);
				t.not(
					again.Messages?.[0].ReceiptHandle,
					first.Messages?.[0].ReceiptHandle,
				);
				await c.destroy();
			},
		);

		await t.test("default visibilityTimeout from constructor", async (t) => {
			const c = new FakeSQSClient({ visibilityTimeout: 0.2 });
			await c.sendMessage(arn, { MessageBody: "a" });
			await rx(c, arn);
			const res = await rx(c, arn, { WaitTimeSeconds: 1 });
			t.equal(res.Messages?.length, 1);
			await c.destroy();
		});

		await t.test("in-flight beyond deadline: long poll gives {}", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			await rx(c, arn);
			t.same(await rx(c, arn, { WaitTimeSeconds: 1 }), {});
			await c.destroy();
		});

		await t.test("changeMessageVisibility 0 makes it visible", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			const { Messages } = await rx(c, arn);
			t.equal(
				await c.changeMessageVisibility(
					arn,
					Messages?.[0].ReceiptHandle ?? "",
					0,
				),
				true,
			);
			t.equal((await rx(c, arn)).Messages?.length, 1);
			await c.destroy();
		});

		await t.test("changeMessageVisibility unknown handle", async (t) => {
			const c = new FakeSQSClient();
			await t.rejects(c.changeMessageVisibility(arn, "nope", 1), {
				message: "ReceiptHandleIsInvalid",
			});
			await c.destroy();
		});

		await t.test("batch: string[] overload", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			await c.sendMessage(arn, { MessageBody: "b" });
			const { Messages } = await rx(c, arn, { MaxNumberOfMessages: 2 });
			const handles = (Messages ?? []).map((m) => m.ReceiptHandle ?? "");
			t.equal(
				await c.changeMessageVisibilityBatch(arn, [...handles, "unknown"], 0),
				true,
			);
			t.equal(
				(await rx(c, arn, { MaxNumberOfMessages: 10 })).Messages?.length,
				2,
			);
			await c.destroy();
		});

		await t.test("batch: object[] overload", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			await c.sendMessage(arn, { MessageBody: "b" });
			const { Messages } = await rx(c, arn, { MaxNumberOfMessages: 2 });
			const [a, b] = Messages ?? [];
			t.equal(
				await c.changeMessageVisibilityBatch(arn, [
					{ receiptHandle: a.ReceiptHandle ?? "", visibilityTimeout: 0 },
					{ receiptHandle: b.ReceiptHandle ?? "", visibilityTimeout: 60 },
					{ receiptHandle: "unknown", visibilityTimeout: 0 },
				]),
				true,
			);
			const next = await rxNow(c, arn, { MaxNumberOfMessages: 10 });
			t.equal(next.Messages?.length, 1);
			t.equal(next.Messages?.[0].Body, "a");
			await c.destroy();
		});

		await t.test("batch: validation errors", async (t) => {
			const c = new FakeSQSClient();
			await t.rejects(c.changeMessageVisibilityBatch(arn, "x" as never, 1), {
				message: "receiptHandles must be an array",
			});
			await t.rejects(c.changeMessageVisibilityBatch(arn, ["a"] as never), {
				message:
					"visibilityTimeout must be provided when receiptHandles is an array of strings",
			});
			// empty array: nothing to validate
			t.equal(await c.changeMessageVisibilityBatch(arn, []), true);
			await c.destroy();
		});
	});

	await t.test("ApproximateReceiveCount and attributes", async (t) => {
		await t.test(
			"count increments, attributes only when requested",
			async (t) => {
				const c = new FakeSQSClient();
				await c.sendMessage(arn, { MessageBody: "a" });
				const r1 = await rx(c, arn, { VisibilityTimeout: 0 });
				t.notOk(r1.Messages?.[0].Attributes);
				const r2 = await rx(c, arn, {
					VisibilityTimeout: 0,
					AttributeNames: ["ApproximateReceiveCount"],
				});
				t.same(r2.Messages?.[0].Attributes, { ApproximateReceiveCount: "2" });
				const r3 = await rx(c, arn, {
					VisibilityTimeout: 0,
					MessageSystemAttributeNames: [
						"ApproximateReceiveCount",
						"SentTimestamp",
					],
				});
				t.equal(r3.Messages?.[0].Attributes?.ApproximateReceiveCount, "3");
				t.match(r3.Messages?.[0].Attributes?.SentTimestamp, /^\d+$/);
				t.notOk(r3.Messages?.[0].Attributes?.MessageGroupId);
				const r4 = await rx(c, arn, { AttributeNames: ["All"] });
				t.equal(r4.Messages?.[0].Attributes?.ApproximateReceiveCount, "4");
				t.match(r4.Messages?.[0].Attributes?.SentTimestamp, /^\d+$/);
				t.match(
					r4.Messages?.[0].Attributes?.ApproximateFirstReceiveTimestamp,
					/^\d+$/,
				);
				// unrequested name only: no Attributes key at all
				await c.sendMessage(arn, { MessageBody: "b" });
				const r5 = await rx(c, arn, { AttributeNames: ["Foo"] });
				t.notOk(r5.Messages?.[0].Attributes);
				await c.destroy();
			},
		);
	});

	await t.test("long polling", async (t) => {
		await t.test(
			"resolves when a message arrives during the wait",
			async (t) => {
				const c = new FakeSQSClient();
				const p = rx(c, arn, { WaitTimeSeconds: 2 });
				await sleep(50);
				const start = Date.now();
				await c.sendMessage(arn, { MessageBody: "late" });
				const res = await p;
				t.equal(res.Messages?.[0].Body, "late");
				t.ok(Date.now() - start < 500);
				await c.destroy();
			},
		);

		await t.test("timer wakes for a delayed message", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "d", DelaySeconds: 0.3 });
			const start = Date.now();
			const res = await rx(c, arn, { WaitTimeSeconds: 2 });
			t.equal(res.Messages?.[0].Body, "d");
			t.ok(Date.now() - start >= 250);
			t.ok(Date.now() - start < 1500);
			await c.destroy();
		});

		await t.test("DelaySeconds hides the message", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "d", DelaySeconds: 60 });
			t.same(await rxNow(c, arn), {});
			t.equal(c.messages(arn).length, 1);
			await c.destroy();
		});

		await t.test("destroy resolves pending receives with {}", async (t) => {
			const c = new FakeSQSClient();
			const p1 = rx(c, arn, { WaitTimeSeconds: 20 });
			const p2 = rx(c, arn, { WaitTimeSeconds: 20 });
			await sleep(20);
			t.same(await c.destroy(), []);
			t.same(await p1, {});
			t.same(await p2, {});
		});
	});

	await t.test("WaitTimeSeconds normalization", async (t) => {
		const c = new FakeSQSClient();
		await c.sendMessage(arn, { MessageBody: "a" });
		for (const [input, expected] of [
			[0, 20],
			[undefined, 20],
			[21, 20],
			[1, 1],
			[7, 7],
		] as const) {
			const req: Record<string, unknown> = {};
			if (input !== undefined) req.WaitTimeSeconds = input;
			await c.sendMessage(arn, { MessageBody: "x" });
			await rx(c, arn, req);
			t.equal(req.WaitTimeSeconds, expected, `${input} -> ${expected}`);
		}
		await c.destroy();
	});

	await t.test("AbortSignal", async (t) => {
		await t.test("already aborted gives {}", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			const res = await rx(c, arn, {}, AbortSignal.abort());
			t.same(res, {});
			t.equal(c.messages(arn)[0].receiveCount, 0);
			await c.destroy();
		});

		await t.test("abort during long poll leaves nothing behind", async (t) => {
			const c = new FakeSQSClient();
			const ac = new AbortController();
			const p = rx(c, arn, { WaitTimeSeconds: 20 }, ac.signal);
			await sleep(20);
			const start = Date.now();
			ac.abort();
			t.same(await p, {});
			t.ok(Date.now() - start < 100);
			// no watcher left: this message must go to the next receive
			await c.sendMessage(arn, { MessageBody: "kept" });
			t.equal(c.messages(arn)[0].receiveCount, 0);
			const res = await rx(c, arn, { WaitTimeSeconds: 1 });
			t.equal(res.Messages?.[0].Body, "kept");
			await c.destroy();
		});
	});

	await t.test("MessageAttributes", async (t) => {
		const bin = new Uint8Array([1, 2, 3]);
		const body = JSON.stringify({ a: 1, b: [1, 2] });
		const attrs = {
			"foo.a": { DataType: "String", StringValue: "A" },
			"foo.b": { DataType: "String", StringValue: "B" },
			bar: { DataType: "Binary", BinaryValue: bin },
		} satisfies Record<string, MessageAttributeValue>;
		const setup = async () => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: body, MessageAttributes: attrs });
			return c;
		};
		const get = async (names?: string[]) => {
			const c = await setup();
			const res = await rx(c, arn, { MessageAttributeNames: names });
			await c.destroy();
			return res.Messages?.[0];
		};

		await t.test("not returned unless requested", async (t) => {
			t.notOk((await get())?.MessageAttributes);
			t.notOk((await get(["nomatch"]))?.MessageAttributes);
		});
		await t.test("All and .*", async (t) => {
			t.same(
				Object.keys((await get(["All"]))?.MessageAttributes ?? {}).sort(),
				["bar", "foo.a", "foo.b"],
			);
			t.equal(
				Object.keys((await get([".*"]))?.MessageAttributes ?? {}).length,
				3,
			);
		});
		await t.test("exact name and Binary stays Uint8Array", async (t) => {
			const m = await get(["bar"]);
			t.same(Object.keys(m?.MessageAttributes ?? {}), ["bar"]);
			t.ok(m?.MessageAttributes?.bar.BinaryValue instanceof Uint8Array);
			t.same(m?.MessageAttributes?.bar.BinaryValue, bin);
		});
		await t.test("prefix foo.*", async (t) => {
			t.same(
				Object.keys((await get(["foo.*"]))?.MessageAttributes ?? {}).sort(),
				["foo.a", "foo.b"],
			);
		});
		await t.test("body untouched", async (t) => {
			t.equal((await get(["All"]))?.Body, body);
		});
	});

	await t.test("FIFO", async (t) => {
		await t.test("SequenceNumber 20 digits, increasing", async (t) => {
			const c = new FakeSQSClient();
			const a = await c.sendMessage(fifo, {
				MessageBody: "a",
				MessageGroupId: "g",
			});
			const b = await c.sendMessage(fifo, {
				MessageBody: "b",
				MessageGroupId: "g",
			});
			t.match(a.SequenceNumber, /^\d{20}$/);
			t.match(b.SequenceNumber, /^\d{20}$/);
			t.ok(BigInt(b.SequenceNumber ?? 0) > BigInt(a.SequenceNumber ?? 0));
			await c.destroy();
		});

		await t.test("missing MessageGroupId: send throws", async (t) => {
			const c = new FakeSQSClient();
			await t.rejects(c.sendMessage(fifo, { MessageBody: "a" }), {
				message: "MissingParameter",
			});
			c.assertNothingSent(fifo);
			await c.destroy();
		});

		await t.test("missing MessageGroupId: batch entry in Failed", async (t) => {
			const c = new FakeSQSClient();
			const res = await c.sendMessageBatch(fifo, [
				{ Id: "ok", MessageBody: "a", MessageGroupId: "g" },
				{ Id: "ko", MessageBody: "b" },
			]);
			t.equal(res.Successful?.length, 1);
			t.match(res.Successful?.[0], {
				Id: "ok",
				SequenceNumber: /^\d{20}$/,
			});
			t.match(res.Failed, [
				{ Id: "ko", Code: "MissingParameter", SenderFault: true },
			]);
			await c.destroy();
		});

		await t.test("explicit deduplication", async (t) => {
			const c = new FakeSQSClient();
			const a = await c.sendMessage(fifo, {
				MessageBody: "a",
				MessageGroupId: "g",
				MessageDeduplicationId: "d1",
			});
			const b = await c.sendMessage(fifo, {
				MessageBody: "different",
				MessageGroupId: "g",
				MessageDeduplicationId: "d1",
			});
			t.equal(b.MessageId, a.MessageId);
			t.equal(b.SequenceNumber, a.SequenceNumber);
			t.equal(c.messages(fifo).length, 1);
			await c.destroy();
		});

		await t.test("content-based deduplication", async (t) => {
			const c = new FakeSQSClient();
			const a = await c.sendMessage(fifo, {
				MessageBody: "same",
				MessageGroupId: "g",
			});
			const b = await c.sendMessage(fifo, {
				MessageBody: "same",
				MessageGroupId: "g",
			});
			t.equal(b.MessageId, a.MessageId);
			t.equal(b.SequenceNumber, a.SequenceNumber);
			t.equal(c.messages(fifo).length, 1);
			await c.destroy();
		});

		await t.test("dedup window expires after 5 minutes", async (t) => {
			const realNow = Date.now;
			t.teardown(() => {
				Date.now = realNow;
			});
			const c = new FakeSQSClient();
			const a = await c.sendMessage(fifo, {
				MessageBody: "same",
				MessageGroupId: "g",
			});
			const base = realNow();
			Date.now = () => base + 5 * 60 * 1000 - 1000;
			const inside = await c.sendMessage(fifo, {
				MessageBody: "same",
				MessageGroupId: "g",
			});
			t.equal(inside.MessageId, a.MessageId);
			Date.now = () => base + 5 * 60 * 1000 + 1000;
			const b = await c.sendMessage(fifo, {
				MessageBody: "same",
				MessageGroupId: "g",
			});
			t.not(b.MessageId, a.MessageId);
			t.not(b.SequenceNumber, a.SequenceNumber);
			t.equal(c.messages(fifo).length, 2);
			Date.now = realNow;
			await c.destroy();
		});

		await t.test("same group delivered in order in one receive", async (t) => {
			const client = new FakeSQSClient();
			await client.sendMessage(fifo, {
				MessageBody: "g1-a",
				MessageGroupId: "g1",
			});
			await client.sendMessage(fifo, {
				MessageBody: "g1-b",
				MessageGroupId: "g1",
			});
			await client.sendMessage(fifo, {
				MessageBody: "g2-a",
				MessageGroupId: "g2",
			});

			const received = await rx(client, fifo, { MaxNumberOfMessages: 10 });

			t.same(
				received.Messages?.map((message) => message.Body),
				["g1-a", "g1-b", "g2-a"],
			);

			await client.destroy();
		});

		await t.test("in-flight group blocked; unblocked on delete", async (t) => {
			const c2 = new FakeSQSClient();
			await c2.sendMessage(fifo, { MessageBody: "g1-a", MessageGroupId: "g1" });
			await c2.sendMessage(fifo, { MessageBody: "g1-b", MessageGroupId: "g1" });
			await c2.sendMessage(fifo, { MessageBody: "g2-a", MessageGroupId: "g2" });
			const one = await rx(c2, fifo);
			t.equal(one.Messages?.[0].Body, "g1-a");
			// g1 is blocked while g1-a is in flight: only g2 is deliverable
			const next = await rxNow(c2, fifo, { MaxNumberOfMessages: 10 });
			t.same(
				next.Messages?.map((m) => m.Body),
				["g2-a"],
			);
			t.same(await rxNow(c2, fifo), {});
			await c2.deleteMessage(fifo, one.Messages?.[0].ReceiptHandle ?? "");
			const unblocked = await rxNow(c2, fifo);
			t.equal(unblocked.Messages?.[0].Body, "g1-b");
			await c2.destroy();
		});

		await t.test("group unblocked by visibility 0", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(fifo, { MessageBody: "a", MessageGroupId: "g" });
			await c.sendMessage(fifo, { MessageBody: "b", MessageGroupId: "g" });
			const one = await rx(c, fifo);
			t.same(await rxNow(c, fifo), {});
			await c.changeMessageVisibility(
				fifo,
				one.Messages?.[0].ReceiptHandle ?? "",
				0,
			);
			const again = await rxNow(c, fifo);
			// order preserved: a comes back first
			t.equal(again.Messages?.[0].Body, "a");
			await c.destroy();
		});

		await t.test("FIFO attributes", async (t) => {
			const c = new FakeSQSClient();
			const sent = await c.sendMessage(fifo, {
				MessageBody: "a",
				MessageGroupId: "grp",
				MessageDeduplicationId: "dd",
			});
			const res = await rx(c, fifo, { AttributeNames: ["All"] });
			t.match(res.Messages?.[0].Attributes, {
				MessageGroupId: "grp",
				MessageDeduplicationId: "dd",
				SequenceNumber: sent.SequenceNumber,
			});
			await c.destroy();
		});

		await t.test("FIFO fields ignored on standard queue", async (t) => {
			const c = new FakeSQSClient();
			const sent = await c.sendMessage(arn, {
				MessageBody: "a",
				MessageGroupId: "g",
				MessageDeduplicationId: "d",
			});
			t.notOk("SequenceNumber" in sent);
			const again = await c.sendMessage(arn, {
				MessageBody: "a",
				MessageGroupId: "g",
				MessageDeduplicationId: "d",
			});
			t.not(again.MessageId, sent.MessageId);
			const res = await rx(c, arn, {
				AttributeNames: ["All"],
				MaxNumberOfMessages: 5,
			});
			t.equal(res.Messages?.length, 2);
			t.notOk(res.Messages?.[0].Attributes?.MessageGroupId);
			t.notOk(res.Messages?.[0].Attributes?.SequenceNumber);
			await c.destroy();
		});
	});

	await t.test("delete", async (t) => {
		await t.test("deleteMessage invalid handle", async (t) => {
			const c = new FakeSQSClient();
			await t.rejects(c.deleteMessage(arn, "nope"), {
				message: "ReceiptHandleIsInvalid",
			});
			await c.destroy();
		});

		await t.test("stale receipt handles", async (t) => {
			const receiveTwice = async (client: FakeSQSClient) => {
				await client.sendMessage(arn, { MessageBody: "a" });

				const first = await rx(client, arn, { VisibilityTimeout: 0.05 });

				await sleep(80);

				const second = await rx(client, arn, { VisibilityTimeout: 30 });

				return {
					stale: first.Messages?.[0].ReceiptHandle ?? "",
					current: second.Messages?.[0].ReceiptHandle ?? "",
				};
			};

			await t.test("deleteMessage deletes the message", async (t) => {
				const client = new FakeSQSClient();
				const { stale, current } = await receiveTwice(client);

				t.not(stale, current);
				t.equal(await client.deleteMessage(arn, stale), true);
				t.equal(client.messages(arn).length, 0);
				client.assertDeleted(arn, 1);

				await client.destroy();
			});

			await t.test("deleteMessageBatch deletes the message", async (t) => {
				const client = new FakeSQSClient();
				const { stale } = await receiveTwice(client);

				t.equal(await client.deleteMessageBatch(arn, [stale]), true);
				t.equal(client.messages(arn).length, 0);

				await client.destroy();
			});

			await t.test("changeMessageVisibility applies", async (t) => {
				const client = new FakeSQSClient();
				const { stale } = await receiveTwice(client);

				t.equal(await client.changeMessageVisibility(arn, stale, 0), true);
				t.equal((await rxNow(client, arn)).Messages?.length, 1);

				await client.destroy();
			});

			await t.test("handle of a deleted message", async (t) => {
				const client = new FakeSQSClient();
				const { current } = await receiveTwice(client);

				await client.deleteMessage(arn, current);

				t.equal(await client.deleteMessage(arn, current), true);
				await t.rejects(client.changeMessageVisibility(arn, current, 0), {
					message: "InvalidParameterValue",
				});
				t.equal(
					await client.changeMessageVisibilityBatch(arn, [current], 0),
					true,
				);
				client.assertDeleted(arn, 1);

				await client.destroy();
			});
		});

		await t.test("deleteMessageBatch mixed valid/invalid", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			const { Messages } = await rx(c, arn);
			t.equal(
				await c.deleteMessageBatch(arn, [
					"bad",
					Messages?.[0].ReceiptHandle ?? "",
				]),
				true,
			);
			t.equal(c.messages(arn).length, 0);
			c.assertDeleted(arn, 1);
			await c.destroy();
		});

		await t.test("deleteMessageBatch non-array", async (t) => {
			const c = new FakeSQSClient();
			await t.rejects(c.deleteMessageBatch(arn, "x" as never), {
				message: "receiptHandles must be an array",
			});
			await c.destroy();
		});
	});

	await t.test("sendMessageBatch", async (t) => {
		await t.test("auto-assigned Ids", async (t) => {
			const c = new FakeSQSClient();
			const items = [
				{ MessageBody: "a" },
				{ Id: "mine", MessageBody: "b" },
			] as SendMessageBatchItem[];
			const res = await c.sendMessageBatch(arn, items);
			t.equal(res.Successful?.length, 2);
			t.notOk(res.Failed);
			t.ok(res.Successful?.[0].Id);
			t.equal(res.Successful?.[1].Id, "mine");
			t.notOk("SequenceNumber" in (res.Successful?.[0] ?? {}));
			t.equal(c.messages(arn).length, 2);
			await c.destroy();
		});

		await t.test("non-array", async (t) => {
			const c = new FakeSQSClient();
			await t.rejects(c.sendMessageBatch(arn, "x" as never), {
				message: "messages must be an array",
			});
			await c.destroy();
		});
	});

	await t.test("helpers", async (t) => {
		await t.test("assertSent", async (t) => {
			const c = new FakeSQSClient();
			t.throws(() => c.assertSent(arn), AssertionError);
			await c.sendMessage(arn, { MessageBody: "a" });
			t.doesNotThrow(() => c.assertSent(arn));
			t.doesNotThrow(() => c.assertSent(arn, (m) => m.MessageBody === "a"));
			t.throws(
				() => c.assertSent(arn, (m) => m.MessageBody === "z"),
				AssertionError,
			);
			await c.destroy();
		});

		await t.test("assertSentTimes", async (t) => {
			const c = new FakeSQSClient();
			t.doesNotThrow(() => c.assertSentTimes(arn, 0));
			await c.sendMessage(arn, { MessageBody: "a" });
			t.doesNotThrow(() => c.assertSentTimes(arn, 1));
			t.throws(() => c.assertSentTimes(arn, 2), AssertionError);
			await c.destroy();
		});

		await t.test("assertNothingSent", async (t) => {
			const c = new FakeSQSClient();
			t.doesNotThrow(() => c.assertNothingSent());
			t.doesNotThrow(() => c.assertNothingSent(arn));
			await c.sendMessage(arn, { MessageBody: "a" });
			t.throws(() => c.assertNothingSent(arn), AssertionError);
			t.throws(() => c.assertNothingSent(), AssertionError);
			t.doesNotThrow(() => c.assertNothingSent(fifo));
			await c.destroy();
		});

		await t.test("assertDeleted", async (t) => {
			const c = new FakeSQSClient();
			t.throws(() => c.assertDeleted(arn), AssertionError);
			await c.sendMessage(arn, { MessageBody: "a" });
			const { Messages } = await rx(c, arn);
			await c.deleteMessage(arn, Messages?.[0].ReceiptHandle ?? "");
			t.doesNotThrow(() => c.assertDeleted(arn));
			t.doesNotThrow(() => c.assertDeleted(arn, 1));
			t.throws(() => c.assertDeleted(arn, 2), AssertionError);
			await c.destroy();
		});

		await t.test("sent() and messages() return copies", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			c.sent(arn).pop();
			t.equal(c.sent(arn).length, 1);
			c.messages(arn)[0].Body = "mutated";
			c.messages(arn).pop();
			t.equal(c.messages(arn).length, 1);
			t.equal(c.messages(arn)[0].Body, "a");
			await c.destroy();
		});
	});

	await t.test("waitUntilDrained", async (t) => {
		await t.test("resolves immediately on empty queue", async (t) => {
			const c = new FakeSQSClient();
			await c.waitUntilDrained(arn);
			t.pass();
			await c.destroy();
		});

		await t.test("resolves after deletes", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			await c.sendMessage(arn, { MessageBody: "b" });
			const { Messages } = await rx(c, arn, { MaxNumberOfMessages: 2 });
			let drained = false;
			const p = c.waitUntilDrained(arn).then(() => {
				drained = true;
			});
			await c.deleteMessage(arn, Messages?.[0].ReceiptHandle ?? "");
			await sleep(10);
			t.equal(drained, false);
			await c.deleteMessage(arn, Messages?.[1].ReceiptHandle ?? "");
			await p;
			t.equal(drained, true);
			await c.destroy();
		});

		await t.test("rejects on timeout", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			await t.rejects(c.waitUntilDrained(arn, { timeout: 50 }), {
				message: /not drained within 50ms/,
			});
			await c.destroy();
		});

		await t.test("rejects on destroy", async (t) => {
			const c = new FakeSQSClient();
			await c.sendMessage(arn, { MessageBody: "a" });
			const p = c.waitUntilDrained(arn);
			await c.destroy();
			await t.rejects(p, { message: "FakeSQSClient destroyed" });
		});

		await t.test("rejects immediately when called after destroy", async (t) => {
			const client = new FakeSQSClient();
			await client.sendMessage(arn, { MessageBody: "a" });
			await client.destroy();

			const startedAt = Date.now();

			await t.rejects(client.waitUntilDrained(arn, { timeout: 5000 }), {
				message: "FakeSQSClient destroyed",
			});
			t.ok(Date.now() - startedAt < 1000);
		});
	});

	await t.test("send input is copied, not shared", async (t) => {
		await t.test(
			"mutating the sent object does not change the fake",
			async (t) => {
				const client = new FakeSQSClient();
				const bin = new Uint8Array([1, 2, 3]);
				const message = {
					MessageBody: "body",
					MessageAttributes: {
						foo: { DataType: "String", StringValue: "a" },
						bar: { DataType: "Binary", BinaryValue: bin },
					},
				} satisfies SendMessage;

				await client.sendMessage(arn, message);

				message.MessageBody = "changed";
				message.MessageAttributes.foo.StringValue = "changed";
				bin[0] = 9;

				t.equal(client.sent(arn)[0].MessageBody, "body");
				t.equal(client.sent(arn)[0].MessageAttributes?.foo.StringValue, "a");

				const received = await rx(client, arn, {
					MessageAttributeNames: ["All"],
				});
				const receivedMessage = received.Messages?.[0];

				t.equal(receivedMessage?.Body, "body");
				t.equal(receivedMessage?.MessageAttributes?.foo.StringValue, "a");
				t.ok(
					receivedMessage?.MessageAttributes?.bar.BinaryValue instanceof
						Uint8Array,
				);
				t.same(
					receivedMessage?.MessageAttributes?.bar.BinaryValue,
					new Uint8Array([1, 2, 3]),
				);

				await client.destroy();
			},
		);

		await t.test(
			"mutating a received message does not affect redelivery",
			async (t) => {
				const client = new FakeSQSClient();
				await client.sendMessage(arn, {
					MessageBody: "body",
					MessageAttributes: {
						foo: { DataType: "String", StringValue: "a" },
					},
				});

				const request = {
					MessageAttributeNames: ["All"],
					VisibilityTimeout: 0,
				};
				const first = await rx(client, arn, request);
				const firstAttribute = first.Messages?.[0].MessageAttributes?.foo;

				if (firstAttribute) {
					firstAttribute.StringValue = "changed";
				}

				const second = await rx(client, arn, request);

				t.equal(second.Messages?.[0].MessageAttributes?.foo.StringValue, "a");
				t.equal(
					client.messages(arn)[0].MessageAttributes?.foo.StringValue,
					"a",
				);

				const stored = client.messages(arn)[0].MessageAttributes?.foo;

				if (stored) {
					stored.StringValue = "changed";
				}

				t.equal(
					client.messages(arn)[0].MessageAttributes?.foo.StringValue,
					"a",
				);

				await client.destroy();
			},
		);
	});

	await t.test("failNext", async (t) => {
		await t.test("fails once, then normal", async (t) => {
			const c = new FakeSQSClient();
			const err = new Error("boom");
			c.failNext("sendMessage", err);
			await t.rejects(c.sendMessage(arn, { MessageBody: "a" }), err);
			c.assertNothingSent(arn);
			await c.sendMessage(arn, { MessageBody: "a" });
			c.assertSentTimes(arn, 1);
			await c.destroy();
		});

		await t.test("multiple errors queue in FIFO order", async (t) => {
			const c = new FakeSQSClient();
			c.failNext("deleteMessage", new Error("one"));
			c.failNext("deleteMessage", new Error("two"));
			await t.rejects(c.deleteMessage(arn, "x"), { message: "one" });
			await t.rejects(c.deleteMessage(arn, "x"), { message: "two" });
			await t.rejects(c.deleteMessage(arn, "x"), {
				message: "ReceiptHandleIsInvalid",
			});
			await c.destroy();
		});
	});

	await t.test("after destroy", async (t) => {
		const c = new FakeSQSClient();
		await c.destroy();
		t.same(await c.destroy(), []);
		const msg = { message: "FakeSQSClient destroyed" };
		await t.rejects(c.sendMessage(arn, { MessageBody: "a" }), msg);
		await t.rejects(c.sendMessageBatch(arn, []), msg);
		await t.rejects(rx(c, arn), msg);
		await t.rejects(c.deleteMessage(arn, "x"), msg);
		await t.rejects(c.deleteMessageBatch(arn, []), msg);
		await t.rejects(c.changeMessageVisibility(arn, "x", 1), msg);
		await t.rejects(c.changeMessageVisibilityBatch(arn, [], 1), msg);
	});
});
