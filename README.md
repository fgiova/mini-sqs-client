# mini sqs client using undici

[![NPM version](https://img.shields.io/npm/v/@fgiova/mini-sqs-client.svg?style=flat)](https://www.npmjs.com/package/@fgiova/mini-sqs-client)
![CI workflow](https://github.com/fgiova/mini-sqs-client/actions/workflows/node.js.yml/badge.svg)
[![TypeScript](https://img.shields.io/badge/%3C%2F%3E-TypeScript-%230074c1.svg)](http://www.typescriptlang.org/)
[![Linted with Biome](https://img.shields.io/badge/Linted_with-Biome-60a5fa?style=flat&logo=biome)](https://biomejs.dev)
[![Maintainability](https://qlty.sh/gh/fgiova/projects/mini-sqs-client/maintainability.svg)](https://qlty.sh/gh/fgiova/projects/mini-sqs-client)
[![Code Coverage](https://qlty.sh/gh/fgiova/projects/mini-sqs-client/coverage.svg)](https://qlty.sh/gh/fgiova/projects/mini-sqs-client)

## Description
This module allows minimal set of SQS service functions using the aws-json protocol with "undici" as http agent.<br />
The @fgiova/aws-signature module is used for signing requests to optimize performance. <br />

Are supported:
- sending messages (single and batch)
- receiving messages
- deleting messages (single and batch)
- changing message visibility (single and batch)

## Requirements
Node.js ^22.14.0 || >= 24.10.0

## Installation
```bash
npm install @fgiova/mini-sqs-client
```
## Usage

```typescript
import {MiniSQSClient} from '@fgiova/mini-sqs-client'

const client = new MiniSQSClient("eu-central-1");

await client.sendMessage("arn:aws:sqs:eu-central-1:000000000000:test", {
	MessageBody: "Hello world",
	MessageAttributes: {
		"my-attribute": {
			DataType: "String",
			StringValue: "my-value"
		}
	}
});

const result = await client.receiveMessage("arn:aws:sqs:eu-central-1:000000000000:test", {
	WaitTimeSeconds: 20,
	MaxNumberOfMessages: 1,
	MessageAttributeNames: ["my-attribute"]
});

const message = result.Messages[0];

await client.changeMessageVisibility(
	"arn:aws:sqs:eu-central-1:000000000000:test",
	message.ReceiptHandle,
	10
);

// batch: same timeout for every handle, or one timeout per handle
await client.changeMessageVisibilityBatch(
	"arn:aws:sqs:eu-central-1:000000000000:test",
	result.Messages.map((m) => m.ReceiptHandle),
	30
);
await client.changeMessageVisibilityBatch(
	"arn:aws:sqs:eu-central-1:000000000000:test",
	result.Messages.map((m, i) => ({ receiptHandle: m.ReceiptHandle, visibilityTimeout: 10 * (i + 1) }))
);

console.log(message.Body);

await client.deleteMessage("arn:aws:sqs:eu-central-1:000000000000:test", message.ReceiptHandle);
```

## API

```typescript
MiniSQSClient(region: string, endpoint?: string, undiciOptions?: Pool.Options, signer?: Signer | SignerOptions)
MiniSQSClient.sendMessage(queueARN: string, message: SendMessage): Promise<SendMessageResult>
MiniSQSClient.sendMessageBatch(queueARN: string, messages: SendMessageBatchItem[]): Promise<SendMessageBatchResult>
MiniSQSClient.receiveMessage(queueARN: string, options: ReceiveMessage, requestOptions?: { signal?: AbortSignal }): Promise<ReceiveMessageResult>
MiniSQSClient.deleteMessage(queueARN: string, receiptHandle: string): Promise<boolean>
MiniSQSClient.deleteMessageBatch(queueARN: string, receiptHandles: string[]): Promise<boolean>
MiniSQSClient.changeMessageVisibility(queueARN: string, receiptHandle: string, visibilityTimeout: number): Promise<boolean>
MiniSQSClient.changeMessageVisibilityBatch(queueARN: string, receiptHandles: string[], visibilityTimeout: number): Promise<boolean>
MiniSQSClient.changeMessageVisibilityBatch(queueARN: string, receiptHandles: { receiptHandle: string; visibilityTimeout: number }[]): Promise<boolean>
MiniSQSClient.destroy(signer?: boolean): Promise<any[]>
```

All types are defined in [schemas.ts](./src/schemas.ts) and are derived from the [AWS SQS API](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_Operations.html) <br />
The main difference is that batch operations are not limited to 10 items, but accept any number of items and provide for running the batches needed to exhaust the total number of items.

### Aborting a long poll
`receiveMessage` accepts an optional third argument `{ signal?: AbortSignal }`.
Aborting the signal resolves the call with `{}` (no messages) instead of rejecting, and an already-aborted signal returns `{}` without sending a request.
This is useful for a graceful consumer shutdown while a long poll is in flight.

```typescript
const controller = new AbortController();

const poll = client.receiveMessage(queueARN, { WaitTimeSeconds: 20 }, { signal: controller.signal });
// on shutdown
controller.abort();
const result = await poll; // {}
```

### Binary attributes
A `BinaryValue` in `MessageAttributes` is base64-encoded automatically on send (`sendMessage`, `sendMessageBatch`) and decoded to a `Uint8Array` on receive.

### SQSClientLike
The package exports the `SQSClientLike` interface, implemented by both `MiniSQSClient` and the test fake. Type your own code against it to be able to inject either one.

## Testing
`FakeSQSClient` is an in-memory implementation of `SQSClientLike` for unit tests, with no network and no LocalStack needed.
It works from both ESM and CJS:

```typescript
import { FakeSQSClient } from "@fgiova/mini-sqs-client/testing"
```

Accept `SQSClientLike` in your own code so the fake can be injected:

```typescript
import type { SQSClientLike } from "@fgiova/mini-sqs-client"

export const publish = (sqs: SQSClientLike, body: string) =>
	sqs.sendMessage(queueARN, { MessageBody: body });
```

Producer:

```typescript
const sqs = new FakeSQSClient();
await publish(sqs, "hello");

sqs.assertSent(queueARN, (m) => m.MessageBody === "hello");
sqs.assertSentTimes(queueARN, 1);
```

Consumer:

```typescript
const sqs = new FakeSQSClient();
await sqs.sendMessage(queueARN, { MessageBody: "job" });

const consumer = (async () => {
	const { Messages = [] } = await sqs.receiveMessage(queueARN, { MaxNumberOfMessages: 10 });
	await sqs.deleteMessageBatch(queueARN, Messages.map((m) => m.ReceiptHandle as string));
})();

await sqs.waitUntilDrained(queueARN);
await consumer;
```

Fault injection: the next call to a method rejects with the given error, without touching state.

```typescript
sqs.failNext("sendMessage", new Error("boom"));
await assert.rejects(publish(sqs, "x"), /boom/);
```

### Helpers
Assertions use `node:assert`, so they work with any runner (tap, node:test, vitest).

| Helper | Description |
| --- | --- |
| `sent(arn)` | Copy of every `SendMessage` sent to the queue |
| `messages(arn)` | Messages still in the queue (visible and in-flight) |
| `assertSent(arn, predicate?)` | At least one message sent (matching `predicate`, if given) |
| `assertSentTimes(arn, n)` | Exactly `n` messages sent |
| `assertNothingSent(arn?)` | Nothing sent to the queue (or to any queue) |
| `assertDeleted(arn, n?)` | At least one delete, or exactly `n` |
| `waitUntilDrained(arn, { timeout = 5000 }?)` | Resolves when the queue is empty, rejects on timeout |
| `failNext(method, error)` | Next call to `method` rejects with `error` |

The constructor accepts `{ visibilityTimeout?: number }` (default 30 seconds).

### Supported semantics

| Feature | Behavior |
| --- | --- |
| Visibility timeout | Default 30s, overridable per receive with `VisibilityTimeout`, and with `changeMessageVisibility` / `changeMessageVisibilityBatch` |
| Long polling | `WaitTimeSeconds` normalized like the real client: 0, missing or > 20 becomes 20 |
| `AbortSignal` | Aborting a pending `receiveMessage` resolves `{}` |
| System attributes | `ApproximateReceiveCount`, `SentTimestamp`, `ApproximateFirstReceiveTimestamp`, only when requested |
| `MessageAttributes` | Returned only when requested; `BinaryValue` stays a `Uint8Array`; the body is never parsed |
| `DelaySeconds` | Per-message delay on standard queues |
| Batches | `sendMessageBatch` returns `Successful` / `Failed` |
| Receipt handles | Any handle issued for a message works, not only the latest, as in SQS. A handle never issued rejects with `ReceiptHandleIsInvalid` (`deleteMessage`, `changeMessageVisibility`). Deleting an already deleted message resolves; changing its visibility rejects with `InvalidParameterValue`. Batch calls ignore invalid handles, like the real client |

FIFO queues (ARN ending in `.fifo`):
- `MessageGroupId` is required, otherwise `MissingParameter` (a `Failed` entry in batches).
- Deduplication within a 5-minute window, by explicit `MessageDeduplicationId` or implicitly by the sha256 of the body. A duplicate returns the original `MessageId` and `SequenceNumber`. The duplicate is still recorded in `sent()` (and counted by `assertSentTimes`), because it was sent; `messages()` shows only the stored copy.
- Every message gets a `SequenceNumber`.
- Order is kept per group, and a group with an in-flight message is blocked until it is deleted or becomes visible again.

Not supported: DLQ/redrive, retention, per-message `DelaySeconds` on FIFO, `MD5OfMessageAttributes`, ARN region check, `reset()` (create a new instance instead).
Errors are just the SQS error code as message, e.g. `ReceiptHandleIsInvalid`.

`destroy()` resolves pending receives with `{}` and rejects pending `waitUntilDrained`; any later call rejects.

### Contract test
`test/contract.ts` runs the same suite against `FakeSQSClient` and against `MiniSQSClient` on LocalStack, as part of `npm test`.
The tap `before` hook starts LocalStack with [testcontainers](https://node.testcontainers.org/), so Docker must be running.
To use a LocalStack you already run, skip the container with `TEST_LOCAL=true`:

```bash
LOCALSTACK_ENDPOINT=http://localhost:4566 npm run test:local
```

## License
Licensed under [MIT](./LICENSE).

