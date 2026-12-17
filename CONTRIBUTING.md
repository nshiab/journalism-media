# How to contribute

Issues, questions and contributions are welcome in the
[GitHub repository](https://github.com/nshiab/journalism-media).

Use Node.js 24.21.0 or later. Fork or clone the repository, create a branch,
then install the locked development dependencies:

```sh
npm ci
```

Implement functions in `src/` and their tests in `test/`. Keep public JSDoc
comments and examples up to date. Documentation generation requires JSDoc for
public functions, classes, methods and accessors. Keep `.ts` extensions in relative source
imports. Vite+ bundles the source into the published JavaScript.

| Command                                       | Purpose                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `vp test`                                     | Run all Vitest tests once                                                            |
| `vp test watch test/media/splitMedia.test.ts` | Run one test file and watch for changes during development                           |
| `npm run all-tests`                           | Check formatting, lint and types, run tests, and build the package and documentation |

The documentation website in `site/`, Markdown pages in `docs/`, and root
`llm.md` and `llms.txt` files are generated automatically. Do not edit them by hand.

If `vp` is not installed globally, use `npx vp` to run the project's local version.

Run `npm run all-tests` before opening a pull request. Explain the behavior
changed and any relevant test results in your PR.

## Benchmark

Run `npm run benchmark` with the sample media or `npm run benchmark -- ./data`
with a local folder. The benchmark runs three pairs of fresh splits and
restores without transcription. It checks that the returned rows match and
removes the temporary output after each pair.

Each measurement runs in a separate Node process. The table shows elapsed
time inside `splitMedia()` in milliseconds and peak process memory (RSS) in MiB.
The OS may cache input files between runs.
