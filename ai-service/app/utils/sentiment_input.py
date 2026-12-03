"""Input contract for sentiment inference requests."""

MAX_SENTIMENT_TEXT_LENGTH = 10_000
JS_TRIM_WHITESPACE = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


class SentimentInputError(ValueError):
    def __init__(self, code: str, message: str, status_code: int):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def _utf16_length(value: str) -> int:
    """Match JavaScript String.length, including non-BMP characters."""
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def validate_sentiment_text(value: object) -> str:
    if not isinstance(value, str):
        raise SentimentInputError("SENTIMENT_INPUT_TYPE_INVALID", "Text harus berupa string.", 400)
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise SentimentInputError(
            "SENTIMENT_INPUT_UNICODE_INVALID",
            "Text berisi Unicode yang tidak valid.",
            400,
        ) from None
    if _utf16_length(value) > MAX_SENTIMENT_TEXT_LENGTH:
        raise SentimentInputError(
            "SENTIMENT_INPUT_TOO_LONG",
            f"Text maksimal {MAX_SENTIMENT_TEXT_LENGTH} karakter.",
            413,
        )
    text = value.strip(JS_TRIM_WHITESPACE)
    if not text:
        raise SentimentInputError("SENTIMENT_INPUT_TEXT_EMPTY", "Text tidak boleh kosong.", 400)
    return text
