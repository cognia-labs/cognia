import type { ErrorRequestHandler } from "express"

export const handleMockRequestError: ErrorRequestHandler = (error, request, response, next) => {
  if (request.destroyed && !request.complete && error?.type === "request.aborted") {
    response.destroy()
    return
  }
  next(error)
}
