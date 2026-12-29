# @openconditions/model

This package defines [features, situations, observations and offers](../../docs/model.md). It supplies the shared record types, validation and registry functions used to generate JSON Schema, database constraints and the [registry reference](../../docs/registry.md).

A domain registers its codes with `defineKind`, `defineProperty`, `defineVocabulary`, `defineEffect`, `defineSelector` and `defineResultSchema`. The [assembled registry and schemas](../model-registry) live in `@openconditions/model-registry`. The model package has no dependency on another OpenConditions package.
