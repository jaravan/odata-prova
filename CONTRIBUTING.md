# Contributing

Issues and pull requests are welcome. For a bug, a feature, or a `metadata.xml` the server can't handle, [open an issue](https://github.com/jaravan/odata-prova/issues/new/choose) first.

## Set up

You need Node.js 22.18 or later with Corepack (`corepack enable`, for the pinned Yarn 4), and Docker to build the image. 22.18 is the first Node 22 release that runs TypeScript files directly, which the tests and `yarn dev` rely on.

Users need less. The published package runs compiled JavaScript, so its `engines` field asks only for Node 22.13, the first release with `node:sqlite` (which `--persist` uses).

```sh
yarn install
yarn dev        # serves examples/PurchaseOrderSrv on port 3000, restarting on changes
node server.ts examples/TripPin   # any other model
```

## Test

```sh
yarn test
yarn typecheck
yarn lint
yarn format:check   # yarn format fixes it
yarn test:coverage  # the tests, with a coverage report per file
yarn test:postgres  # the persistence tests against PostgreSQL, in Docker
```

CI runs these checks on every push and pull request. Its tests run as `yarn test:coverage`, which fails below 95% of lines, 85% of branches or 90% of functions.

CI also builds the Docker image and runs it the way users do. You can do that locally too, with Docker:

```sh
docker build -t odata-prova:test .
yarn test:image
```

## Changes

- One change per commit, with a [Conventional Commits](https://www.conventionalcommits.org/) message, e.g. `fix(filter): ...`, `feat(v4): ...`, `docs(readme): ...`.
- A fix comes with a test that fails without it. For a metadata problem, add the smallest `metadata.xml` that shows it under `test/fixtures/`.
- Tests use the fixtures, not `examples/`: the example data there may change. Only `test/models.test.ts` loads the examples, to check that each one still works.
- Only add third-party files, such as sample metadata or data, if their license allows it, and credit them in [NOTICE](NOTICE).

## How it's built

AI tools are used in writing the code. The maintainer decides the design and how each change is tested, reviews the code and its test results, and makes every commit and release.

Trust comes from the checks, whoever wrote the code: every fix comes with a test that fails without it, CI runs the full suite on every push, and changes are also checked with fuzzing and against real Fiori apps.

Contributions made with AI tools are welcome on the same terms as any other: you understand the change and can explain it, and it comes with a test.
