import { createHash, randomUUID } from "node:crypto";
import "./helpers/localtest.ts";
import {
	CreateQueueCommand,
	DeleteQueueCommand,
	GetQueueAttributesCommand,
	SQSClient,
} from "@aws-sdk/client-sqs";
import { type Test, test } from "tap";
import { MiniSQSClient, type SQSClientLike } from "../src/index.ts";
import { FakeSQSClient } from "../src/testing.ts";

const REGION = "eu-central-1";
const ACCOUNT = "000000000000";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Harness {
	client: SQSClientLike;
	arn: string;
	cleanup(): Promise<void>;
}
type MakeHarness = (kind: "standard" | "fifo") => Promise<Harness>;

const fakeHarness: MakeHarness = async (kind) => {
	const client = new FakeSQSClient();
	const name = `q-${randomUUID()}${kind === "fifo" ? ".fifo" : ""}`;
	return {
		client,
		arn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`,
		cleanup: async () => {
			await client.destroy();
		},
	};
};

const localstackHarness: MakeHarness = async (kind) => {
	const endpoint = process.env.LOCALSTACK_ENDPOINT;
	const sqs = new SQSClient({ endpoint, region: REGION });
	const { QueueUrl } = await sqs.send(
		new CreateQueueCommand({
			QueueName: `q-${randomUUID()}${kind === "fifo" ? ".fifo" : ""}`,
			...(kind === "fifo" && {
				Attributes: { FifoQueue: "true", ContentBasedDeduplication: "true" },
			}),
		}),
	);
	const { Attributes } = await sqs.send(
		new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["QueueArn"] }),
	);
	const client = new MiniSQSClient(REGION, endpoint);
	return {
		client,
		arn: Attributes?.QueueArn as string,
		cleanup: async () => {
			try {
				await sqs.send(new DeleteQueueCommand({ QueueUrl }));
			} finally {
				await client.destroy();
				sqs.destroy();
			}
		},
	};
};

/** Receive until `n` messages are collected (or ~10s pass), without deleting. */
async function receiveN(client: SQSClientLike, arn: string, n: number) {
	const out = [];
	const end = Date.now() + 10_000;
	while (out.length < n && Date.now() < end) {
		const { Messages } = await client.receiveMessage(arn, {
			MaxNumberOfMessages: 10,
			WaitTimeSeconds: 1,
			VisibilityTimeout: 60,
		});
		out.push(...(Messages ?? []));
	}
	return out;
}

function contract(t: Test, make: MakeHarness) {
	const withQueue = (
		name: string,
		kind: "standard" | "fifo",
		fn: (t: Test, h: Harness) => Promise<void>,
	) =>
		t.test(name, async (t) => {
			const h = await make(kind);
			try {
				await fn(t, h);
			} finally {
				await h.cleanup();
			}
		});

	withQueue("send then receive", "standard", async (t, { client, arn }) => {
		const sent = await client.sendMessage(arn, { MessageBody: "hello" });
		const { Messages } = await client.receiveMessage(arn, {
			WaitTimeSeconds: 1,
		});
		t.equal(Messages?.length, 1);
		t.equal(Messages?.[0].Body, "hello");
		t.equal(Messages?.[0].MessageId, sent.MessageId);
		t.equal(
			Messages?.[0].MD5OfBody,
			createHash("md5").update("hello").digest("hex"),
		);
	});

	withQueue("empty queue", "standard", async (t, { client, arn }) => {
		const res = await client.receiveMessage(arn, { WaitTimeSeconds: 1 });
		t.notOk(res.Messages?.length);
	});

	withQueue("long polling", "standard", async (t, { client, arn }) => {
		const start = Date.now();
		setTimeout(() => {
			client.sendMessage(arn, { MessageBody: "late" });
		}, 300);
		const { Messages } = await client.receiveMessage(arn, {
			WaitTimeSeconds: 5,
		});
		t.equal(Messages?.[0].Body, "late");
		t.ok(Date.now() - start < 4500);
	});

	withQueue("visibility timeout", "standard", async (t, { client, arn }) => {
		await client.sendMessage(arn, { MessageBody: "v" });
		const first = await client.receiveMessage(arn, {
			WaitTimeSeconds: 1,
			VisibilityTimeout: 2,
		});
		t.equal(first.Messages?.length, 1);
		const hidden = await client.receiveMessage(arn, { WaitTimeSeconds: 1 });
		t.notOk(hidden.Messages?.length);
		await sleep(1500);
		const again = await client.receiveMessage(arn, {
			WaitTimeSeconds: 3,
			AttributeNames: ["All"],
		});
		t.equal(again.Messages?.length, 1);
		t.equal(again.Messages?.[0].Attributes?.ApproximateReceiveCount, "2");
	});

	// two receives of the same message: the first handle is stale afterwards
	const receiveTwice = async (
		client: SQSClientLike,
		arn: string,
		secondVisibility: number,
	) => {
		await client.sendMessage(arn, { MessageBody: "s" });

		const first = await client.receiveMessage(arn, {
			WaitTimeSeconds: 1,
			VisibilityTimeout: 1,
		});

		await sleep(1500);

		const second = await client.receiveMessage(arn, {
			WaitTimeSeconds: 3,
			VisibilityTimeout: secondVisibility,
		});

		return {
			stale: first.Messages?.[0].ReceiptHandle as string,
			current: second.Messages?.[0].ReceiptHandle as string,
		};
	};

	// the message would be visible again by now, unless it was deleted
	const assertGone = async (t: Test, client: SQSClientLike, arn: string) => {
		await sleep(1500);

		const after = await client.receiveMessage(arn, { WaitTimeSeconds: 1 });

		t.notOk(after.Messages?.length);
	};

	withQueue(
		"deleteMessage with a stale handle deletes",
		"standard",
		async (t, { client, arn }) => {
			const { stale, current } = await receiveTwice(client, arn, 1);

			t.not(stale, current);
			t.equal(await client.deleteMessage(arn, stale), true);

			await assertGone(t, client, arn);
		},
	);

	withQueue(
		"deleteMessageBatch with a stale handle deletes",
		"standard",
		async (t, { client, arn }) => {
			const { stale } = await receiveTwice(client, arn, 1);

			t.equal(await client.deleteMessageBatch(arn, [stale]), true);

			await assertGone(t, client, arn);
		},
	);

	withQueue(
		"changeMessageVisibility with a stale handle applies",
		"standard",
		async (t, { client, arn }) => {
			const { stale } = await receiveTwice(client, arn, 30);

			t.equal(await client.changeMessageVisibility(arn, stale, 0), true);

			const again = await client.receiveMessage(arn, { WaitTimeSeconds: 3 });

			t.equal(again.Messages?.[0].Body, "s");
		},
	);

	withQueue(
		"handle of a deleted message",
		"standard",
		async (t, { client, arn }) => {
			const { current } = await receiveTwice(client, arn, 30);

			await client.deleteMessage(arn, current);

			t.equal(await client.deleteMessage(arn, current), true);
			await t.rejects(client.changeMessageVisibility(arn, current, 0));
		},
	);

	withQueue(
		"unknown receipt handle rejects",
		"standard",
		async (t, { client, arn }) => {
			await t.rejects(client.deleteMessage(arn, "garbage"));
			await t.rejects(client.changeMessageVisibility(arn, "garbage", 0));
			t.equal(await client.deleteMessageBatch(arn, ["garbage"]), true);
		},
	);

	withQueue(
		"changeMessageVisibilityBatch to 0",
		"standard",
		async (t, { client, arn }) => {
			await client.sendMessage(arn, { MessageBody: "c" });
			const first = await client.receiveMessage(arn, {
				WaitTimeSeconds: 1,
				VisibilityTimeout: 60,
			});
			const handle = first.Messages?.[0].ReceiptHandle as string;
			t.ok(await client.changeMessageVisibilityBatch(arn, [handle], 0));
			const again = await client.receiveMessage(arn, { WaitTimeSeconds: 3 });
			t.equal(again.Messages?.[0].Body, "c");
		},
	);

	withQueue("sendMessageBatch", "standard", async (t, { client, arn }) => {
		const res = await client.sendMessageBatch(arn, [
			{ Id: "a", MessageBody: "1" },
			{ Id: "b", MessageBody: "2" },
			{ Id: "c", MessageBody: "3" },
		]);
		t.notOk(res.Failed?.length);
		t.same(res.Successful?.map((s) => s.Id).sort(), ["a", "b", "c"]);
	});

	withQueue("deleteMessageBatch", "standard", async (t, { client, arn }) => {
		await client.sendMessageBatch(arn, [
			{ Id: "a", MessageBody: "1" },
			{ Id: "b", MessageBody: "2" },
			{ Id: "c", MessageBody: "3" },
		]);
		const messages = await receiveN(client, arn, 3);
		t.equal(messages.length, 3);
		t.ok(
			await client.deleteMessageBatch(
				arn,
				messages.map((m) => m.ReceiptHandle ?? ""),
			),
		);
		const res = await client.receiveMessage(arn, { WaitTimeSeconds: 1 });
		t.notOk(res.Messages?.length);
	});

	withQueue("MaxNumberOfMessages", "standard", async (t, { client, arn }) => {
		await client.sendMessageBatch(
			arn,
			[1, 2, 3, 4, 5].map((i) => ({ Id: `m${i}`, MessageBody: `${i}` })),
		);
		const res = await client.receiveMessage(arn, {
			MaxNumberOfMessages: 2,
			WaitTimeSeconds: 1,
		});
		const n = res.Messages?.length ?? 0;
		t.ok(n >= 1 && n <= 2);
	});

	withQueue("AbortSignal", "standard", async (t, { client, arn }) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 200);
		const start = Date.now();
		const res = await client.receiveMessage(
			arn,
			{ WaitTimeSeconds: 20 },
			{ signal: controller.signal },
		);
		t.same(res, {});
		t.ok(Date.now() - start < 1000);
	});

	withQueue("MessageAttributes", "standard", async (t, { client, arn }) => {
		const binary = new Uint8Array([0, 1, 2, 250, 255]);
		await client.sendMessage(arn, {
			MessageBody: "attrs",
			MessageAttributes: {
				s: { DataType: "String", StringValue: "text" },
				n: { DataType: "Number", StringValue: "42" },
				b: { DataType: "Binary", BinaryValue: binary },
			},
		});
		const { Messages } = await client.receiveMessage(arn, {
			WaitTimeSeconds: 1,
			MessageAttributeNames: ["All"],
		});
		const attrs = Messages?.[0].MessageAttributes;
		t.equal(attrs?.s.DataType, "String");
		t.equal(attrs?.s.StringValue, "text");
		t.equal(attrs?.n.DataType, "Number");
		t.equal(attrs?.n.StringValue, "42");
		t.equal(attrs?.b.DataType, "Binary");
		t.ok(attrs?.b.BinaryValue instanceof Uint8Array);
		t.same(Array.from(attrs?.b.BinaryValue as Uint8Array), Array.from(binary));
	});

	withQueue(
		"FIFO group blocked in flight",
		"fifo",
		async (t, { client, arn }) => {
			await client.sendMessage(arn, { MessageBody: "1", MessageGroupId: "g" });
			await client.sendMessage(arn, { MessageBody: "2", MessageGroupId: "g" });
			const messages = await receiveN(client, arn, 2);
			const res = await client.receiveMessage(arn, {
				WaitTimeSeconds: 1,
				AttributeNames: ["All"],
			});
			t.notOk(res.Messages?.length, "group blocked while in flight");
			t.equal(messages.length, 2);
		},
	);

	withQueue(
		"FIFO SequenceNumber increasing",
		"fifo",
		async (t, { client, arn }) => {
			const first = await client.sendMessage(arn, {
				MessageBody: "1",
				MessageGroupId: "g",
			});
			const second = await client.sendMessage(arn, {
				MessageBody: "2",
				MessageGroupId: "g",
			});
			t.ok(first.SequenceNumber);
			t.ok(second.SequenceNumber);
			t.ok(
				BigInt(second.SequenceNumber as string) >
					BigInt(first.SequenceNumber as string),
			);
			const { Messages } = await client.receiveMessage(arn, {
				MaxNumberOfMessages: 10,
				WaitTimeSeconds: 1,
				AttributeNames: ["All"],
			});
			const seq = (Messages ?? []).map((m) =>
				BigInt(m.Attributes?.SequenceNumber as string),
			);
			t.ok(seq.length >= 1);
			t.same(
				seq,
				[...seq].sort((a, b) => (a < b ? -1 : 1)),
			);
		},
	);

	withQueue("FIFO deduplication", "fifo", async (t, { client, arn }) => {
		for (let i = 0; i < 2; i++) {
			await client.sendMessage(arn, {
				MessageBody: `dup-${i}`,
				MessageGroupId: "g",
				MessageDeduplicationId: "same",
			});
		}
		const messages = await receiveN(client, arn, 2);
		t.equal(messages.length, 1);
	});

	withQueue("FIFO group ordering", "fifo", async (t, { client, arn }) => {
		for (const body of ["A1", "B1", "A2", "B2"]) {
			await client.sendMessage(arn, {
				MessageBody: body,
				MessageGroupId: body[0],
			});
		}
		const bodies: string[] = [];
		const end = Date.now() + 15_000;
		while (bodies.length < 4 && Date.now() < end) {
			const { Messages } = await client.receiveMessage(arn, {
				MaxNumberOfMessages: 10,
				WaitTimeSeconds: 1,
			});
			for (const m of Messages ?? []) {
				bodies.push(m.Body ?? "");
				await client.deleteMessage(arn, m.ReceiptHandle ?? "");
			}
		}
		t.same(
			bodies.filter((b) => b[0] === "A"),
			["A1", "A2"],
		);
		t.same(
			bodies.filter((b) => b[0] === "B"),
			["B1", "B2"],
		);
	});

	withQueue("FIFO in-flight group", "fifo", async (t, { client, arn }) => {
		for (const body of ["A1", "A2", "B1"]) {
			await client.sendMessage(arn, {
				MessageBody: body,
				MessageGroupId: body[0],
			});
		}
		const first = await client.receiveMessage(arn, {
			MaxNumberOfMessages: 1,
			WaitTimeSeconds: 1,
			VisibilityTimeout: 60,
		});
		t.equal(first.Messages?.[0].Body, "A1");
		const rest = await client.receiveMessage(arn, {
			MaxNumberOfMessages: 10,
			WaitTimeSeconds: 1,
			VisibilityTimeout: 60,
		});
		t.same(
			(rest.Messages ?? []).map((m) => m.Body),
			["B1"],
		);
	});

	withQueue(
		"FIFO missing MessageGroupId",
		"fifo",
		async (t, { client, arn }) => {
			await t.rejects(client.sendMessage(arn, { MessageBody: "x" }));
		},
	);
}

test("SQSClientLike contract", (t) => {
	t.test("FakeSQSClient", (t) => {
		contract(t, fakeHarness);
		t.end();
	});
	t.test("MiniSQSClient (LocalStack)", (t) => {
		contract(t, localstackHarness);
		t.end();
	});
	t.end();
});
