# maxxing

Maxxing is an experiment in building a continuous software engine in multiple languages. The engine takes a bounded goal contract through isolated implementation, independent verification, and safe Git landing.

| Implementation | Status |
| --- | --- |
| [C#](implementations/csharp/README.md) | Verified live self-builds in the campaign repository |
| [Swift](implementations/swift/README.md) | Verified live self-builds in a disposable pilot. Campaign handoff under review. |
| [Ruby](implementations/ruby/README.md) | Verified live self-build and replay in the pilot |
| [TypeScript](implementations/typescript/README.md) | Ruby landed the executable and is building its native queue |

New implementations live in `implementations/<language>/` and own their toolchains. The [continuous software engine specification](https://thisistheway.to/engine/llms-full.txt) describes the shared behavior and adversarial proof obligations. Cross-language fixtures can live at the root once a second implementation needs them.

The [multilingual self-hosting ambition](AMBITION.md) defines the implementation order and the proof required to hand execution to each successor.
