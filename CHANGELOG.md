## [5.3.2](https://github.com/fgiova/mini-sqs-client/compare/5.3.1...5.3.2) (2026-12-04)


### Bug Fixes

* **deps:** update aws-signature to ^5.0.2 and migrate to TypeScript 7 ([d555d94](https://github.com/fgiova/mini-sqs-client/commit/d555d94cf88eb6c98aed944cfbd94d26650bc941))

## [5.3.1](https://github.com/fgiova/mini-sqs-client/compare/5.3.0...5.3.1) (2026-12-04)


### Bug Fixes

* accept stale receipt handles in FakeSQSClient ([aa58975](https://github.com/fgiova/mini-sqs-client/commit/aa58975de6f2feb7bc9e906b00ee3fb93c8c9b65))

# [5.3.0](https://github.com/fgiova/mini-sqs-client/compare/5.2.0...5.3.0) (2026-12-04)


### Bug Fixes

* encode MessageAttributes BinaryValue as base64 ([8b03228](https://github.com/fgiova/mini-sqs-client/commit/8b0322846e4e561207dccc27ca54c1855b39cd4a))
* isolate FakeSQSClient state and reject waitUntilDrained after destroy ([aa2930c](https://github.com/fgiova/mini-sqs-client/commit/aa2930ca8480a48ab4dffec6ae1d70525c416388))


### Features

* add FakeSQSClient under /testing, SQSClientLike and receiveMessage abort ([706586b](https://github.com/fgiova/mini-sqs-client/commit/706586bdf2305c433533a20957a8eb0f855ccab9))

# [5.2.0](https://github.com/fgiova/mini-sqs-client/compare/5.1.0...5.2.0) (2026-10-23)


### Features

* support per-handle visibilityTimeout in changeMessageVisibilityBatch ([075b45c](https://github.com/fgiova/mini-sqs-client/commit/075b45c7c9a746c65b6b429e7fa59fd78646543c))

# [5.1.0](https://github.com/fgiova/mini-sqs-client/compare/5.0.0...5.1.0) (2026-05-08)


### Features

* update @fgiova/aws-signature and package version to 5.0.0 ([b842663](https://github.com/fgiova/mini-sqs-client/commit/b8426632c7175d5f065558402b440841ff0071c1))

# [5.0.0](https://github.com/fgiova/mini-sqs-client/compare/4.0.0...5.0.0) (2026-05-07)


### Bug Fixes

* set Pool clientTtl to mitigate undici keep-alive memory leak ([9dfb85f](https://github.com/fgiova/mini-sqs-client/commit/9dfb85ff308b965a910bddfdc72b9fd49ee7a261))

# [4.0.0](https://github.com/fgiova/mini-sqs-client/compare/3.4.0...4.0.0) (2026-02-12)

# [3.4.0](https://github.com/fgiova/mini-sqs-client/compare/3.3.0...3.4.0) (2025-09-08)


### Features

* implement globalDispatcher as client when is a MockAgent ([cb5d3d5](https://github.com/fgiova/mini-sqs-client/commit/cb5d3d5552e894fd504956879c81922142eedadc))

# [3.3.0](https://github.com/fgiova/mini-sqs-client/compare/3.2.2...3.3.0) (2025-09-08)


### Features

* update aws-signature dependency ([8cb70bb](https://github.com/fgiova/mini-sqs-client/commit/8cb70bbe0be84dd7ed3b22afc8f2d6710bd0128f))

## [3.2.2](https://github.com/fgiova/mini-sqs-client/compare/3.2.1...3.2.2) (2025-09-03)


### Bug Fixes

* update aws-signature dependency ([b7e94ae](https://github.com/fgiova/mini-sqs-client/commit/b7e94ae5fce8cbddda8b9a7216f235c4c06d8c01))

## [3.2.1](https://github.com/fgiova/mini-sqs-client/compare/3.2.0...3.2.1) (2025-09-03)


### Bug Fixes

* fix cjs exports ([09f6314](https://github.com/fgiova/mini-sqs-client/commit/09f63141c336cfbb59eaaf8ee2677eaede6fed63))

# [3.2.0](https://github.com/fgiova/mini-sqs-client/compare/3.1.0...3.2.0) (2025-09-02)


### Features

* update @fgiova/aws-signature ([73c3011](https://github.com/fgiova/mini-sqs-client/commit/73c30111475ad9efa43aca10bc53cf5eb480e2a9))

# [3.1.0](https://github.com/fgiova/mini-sqs-client/compare/3.0.1...3.1.0) (2025-09-02)


### Features

* update dependencies ([e5fe067](https://github.com/fgiova/mini-sqs-client/commit/e5fe0679ec9eaf6dd3b2d938fd8fa2b5e5941b5f))

## [3.0.1](https://github.com/fgiova/mini-sqs-client/compare/3.0.0...3.0.1) (2025-03-11)


### Bug Fixes

* Emit types declarations ([b5ea3c2](https://github.com/fgiova/mini-sqs-client/commit/b5ea3c2e561fe0a652a9f1c4103f090e6ebbae66))

# [3.0.0](https://github.com/fgiova/mini-sqs-client/compare/2.2.1...3.0.0) (2025-03-11)


### Features

* Add ESM export ([34ff057](https://github.com/fgiova/mini-sqs-client/commit/34ff05794ecbc909e5071f84be7b4c859501caba))

## [2.2.1](https://github.com/fgiova/mini-sqs-client/compare/2.2.0...2.2.1) (2023-12-31)


### Bug Fixes

* fix default destroy signer to false if signer is a singleton ([4850274](https://github.com/fgiova/mini-sqs-client/commit/4850274bf57a2c8f59e10354642253b540214e4c))

# [2.2.0](https://github.com/fgiova/mini-sqs-client/compare/2.1.0...2.2.0) (2023-12-29)


### Features

* add support for signer singleton ([43db5d5](https://github.com/fgiova/mini-sqs-client/commit/43db5d5669a7e2f87f9633799740cee1f389d7cd))

# [2.1.0](https://github.com/fgiova/mini-sqs-client/compare/2.0.1...2.1.0) (2023-11-17)


### Features

* add selective destroyer ([96f2647](https://github.com/fgiova/mini-sqs-client/commit/96f264734267646d37df08efb076439539a8f3c9))

## [2.0.1](https://github.com/fgiova/mini-sqs-client/compare/2.0.0...2.0.1) (2023-11-17)


### Bug Fixes

* fix default time wait on receive command ([874c4f3](https://github.com/fgiova/mini-sqs-client/commit/874c4f3d6aea09a190b926081db7ab1e3a67cd73))

# [2.0.0](https://github.com/fgiova/mini-sqs-client/compare/1.0.0...2.0.0) (2023-11-15)

# 1.0.0 (2023-11-10)


### Features

* release ([6fb2459](https://github.com/fgiova/mini-sqs-client/commit/6fb245922df772f4fbc0e1d818190f4f8dc6eabc))
