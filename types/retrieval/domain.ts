// The retrieval domains (ADR-0115 §12). Kept apart from the port contract
// `types/modules/ports/retrieval-domain.ts`, which augments the kernel's port
// and context maps: shared declarations that name a domain (the workflow
// `retrieval.search` node's config) reach the published plugin SDK and plugin
// contract, which must never carry an augmentation of a host module.

export type RetrievalDomainId = "project" | "kb" | "twin" | "code" | "memory"
