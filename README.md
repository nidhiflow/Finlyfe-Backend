# Finly backend

Express/Node REST API for [Finly](https://nidhiflow.in).

- [Architecture and dependency map](docs/ARCHITECTURE.md)
- [Generated OpenAPI operation inventory](docs/openapi.json)
- [Frontend repository](https://github.com/nidhiflow/Finlyfd)
- [Database repository](https://github.com/nidhiflow/finly-db)

Run `npm ci`, then `npm test` for isolated unit and integration tests. For cross-repository verification, clone the other repositories as siblings and run the commands in the architecture guide. Production uses Render and Neon; never put production credentials into tests or GitHub files.
