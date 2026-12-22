/** The `chat.composer.voice` message for each way a dictation can fail. */
export function dictationErrorMessageKey(code: string) {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "errors.permissionDenied"
    case "no-speech":
      return "errors.noSpeech"
    case "dictation-provider-required":
    case "dictation-consent-required":
      return "configureProvider"
    case "dictation-provider-failed":
    case "dictation-provider-unsupported":
      return "providerFailed"
    case "dictation-model-failed":
      return "modelFailed"
    case "dictation-too-long":
      return "tooLong"
    case "unsupported":
      return "errors.unsupported"
    case "audio-capture":
    case "dictation-audio-ended":
      return "errors.noMicrophone"
    default:
      return "errors.generic"
  }
}
