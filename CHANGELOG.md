# Changelog

## [0.3.0](https://github.com/minamorl/gear-ts/compare/v0.2.0...v0.3.0) (2026-12-03)


### ⚠ BREAKING CHANGES

* gear types follow berylx's state flow.
* gear(node, { parse }) wraps a berylx node; the v1.0 gear/machine/seq/par API is removed.
* the 0.2 API (Machine, Kit, PortAdapter, ProgramRegistry, PROGRAM_SUBMIT_TAG, embed) is removed. A gear is now a state machine value composed with seq, par, cron and on.

### Features

* move to the berylx whose put widens the state and whose then carries the output ([#13](https://github.com/minamorl/gear-ts/issues/13)) ([e5b0b6a](https://github.com/minamorl/gear-ts/commit/e5b0b6a97d3d3eb8163f95de9abb4c3523079392))
* rebuild gear around state machines and a composition tree ([#11](https://github.com/minamorl/gear-ts/issues/11)) ([01aae21](https://github.com/minamorl/gear-ts/commit/01aae211cf9464cf71fb829f4cbbbfbc7ae0340d))
* rebuild gear as a container that runs berylx tasks ([#12](https://github.com/minamorl/gear-ts/issues/12)) ([189d17a](https://github.com/minamorl/gear-ts/commit/189d17a1ee6f4fd6a89d3d132ab370575e762f61))


### Bug Fixes

* **runtime:** preserve parallel replay and isolate shared state ([3d60be6](https://github.com/minamorl/gear-ts/commit/3d60be6ff37858bbe1ae4e9967879ac39b0158a7))
* **runtime:** preserve parallel replay and isolate shared state ([d6c2c12](https://github.com/minamorl/gear-ts/commit/d6c2c125bca159cf99a7f0b790ead59296a66b00))

## [0.2.0](https://github.com/minamorl/gear-ts/compare/v0.1.0...v0.2.0) (2026-10-08)


### Features

* add shadow embedding API ([5237861](https://github.com/minamorl/gear-ts/commit/523786129d543ac7a577e5f75e1d05d53885f638))

## 0.1.0 (2026-09-08)


### Features

* **ci:** prepare Gear for public releases ([be0eadd](https://github.com/minamorl/gear-ts/commit/be0eadd632020610de228cc990c293940f81bc68))
