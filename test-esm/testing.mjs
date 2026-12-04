import { createRequire } from "node:module";
import { test } from "tap";
import { FakeSQSClient } from "@fgiova/mini-sqs-client/testing";

const queueARN = "arn:aws:sqs:eu-central-1:000000000000:test";

test("FakeSQSClient (ESM)", async (t) => {
	const client = new FakeSQSClient();
	await client.sendMessage(queueARN, { MessageBody: "hello" });
	const res = await client.receiveMessage(queueARN, {
		MaxNumberOfMessages: 1,
		WaitTimeSeconds: 1,
	});
	t.equal(res.Messages?.length, 1);
	t.equal(res.Messages?.[0].Body, "hello");
	await client.destroy?.();
});

test("FakeSQSClient (CJS via require)", async (t) => {
	const require = createRequire(import.meta.url);
	const cjs = require("@fgiova/mini-sqs-client/testing");
	t.equal(typeof cjs.FakeSQSClient, "function");
});
