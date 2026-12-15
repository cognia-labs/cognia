import React from "react"
import { FolderPicker } from "../components/FolderPicker"
import { emitLocaleMatrix, noop } from "./run-locale-matrix"

emitLocaleMatrix(({ columns, rows }) => (
  <FolderPicker
    initialDir="/workspace"
    width={columns}
    maxRows={rows - 9}
    listDirs={() => Array.from({ length: 40 }, (_, i) => `project-${i}`)}
    onConfirm={noop}
    onCancel={noop}
  />
))
