import type { DocumentMetadata, DocumentType } from "@cognia/document/types"

export interface StoredDocument {
  id: string
  filename: string
  type: DocumentType
  content: string
  embeddableContent?: string
  metadata: DocumentMetadata
  projectId?: string
  collectionId?: string
  isIndexed: boolean
  version: number
  createdAt: Date
  updatedAt: Date
}

export interface DocumentVersion {
  id: string
  documentId: string
  version: number
  content: string
  createdAt: Date
  createdBy?: string
}

export interface DocumentFilter {
  type?: DocumentType
  projectId?: string
  collectionId?: string
  isIndexed?: boolean
  searchQuery?: string
}
