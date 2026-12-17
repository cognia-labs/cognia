package com.cognia.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class CogniaCrashPolicy {
    static final int MAX_INCIDENTS = 50;
    static final long MAX_TOTAL_BYTES = 1024L * 1024L * 1024L;
    static final int MAX_REPORT_BYTES = 100 * 1024 * 1024;
    static final long MAX_AGE_MILLIS = 30L * 24L * 60L * 60L * 1000L;
    static final int MAX_EXIT_RECORDS = 5;
    static final int MAX_TRACE_BYTES = 512 * 1024;
    static final int MAX_REDACTION_DEPTH = 16;

    private static final Pattern BEARER = Pattern.compile(
        "(?i)\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/-]+=*"
    );
    private static final Pattern PRIVATE_KEY_BLOCK = Pattern.compile(
        "(?s)-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----.*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|$)"
    );
    private static final Pattern AWS_KEY = Pattern.compile("\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b");
    private static final Pattern JWT = Pattern.compile(
        "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b"
    );
    private static final Pattern PROVIDER_SECRET = Pattern.compile("\\b(?:sk|rk)-[A-Za-z0-9_-]{24,}\\b");
    private static final Pattern URL_QUERY_SECRET = Pattern.compile(
        "(?i)([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|secret|key|password|sig|signature)=)[^&#\\s\"']+"
    );
    private static final Pattern URL_EMBEDDED_CREDENTIAL = Pattern.compile(
        "(?i)(https?://)[^\\s/:@\"']+:[^\\s/@\"']+@"
    );
    private static final Pattern CREDENTIAL_ASSIGNMENT = Pattern.compile(
        "(?i)(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token)[\"']?\\s*[:=]\\s*(?:\"[^\"\\r\\n\\[\\]]+\"|'[^'\\r\\n\\[\\]]+'|[^\\s,;\\\"'&#\\[\\]]+)"
    );
    private static final Pattern EMAIL = Pattern.compile(
        "(?i)(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}(?![A-Z0-9._%+-])"
    );
    private static final Pattern UNIX_HOME = Pattern.compile("/(Users|home)/[^/\\s]+/");
    private static final Pattern WINDOWS_HOME = Pattern.compile("(?i)[A-Z]:\\\\Users\\\\[^\\\\\\s]+\\\\");
    private static final Pattern CAMEL_BOUNDARY = Pattern.compile("([a-z0-9])([A-Z])");
    private static final Pattern ACRONYM_BOUNDARY = Pattern.compile("([A-Z]+)([A-Z][a-z])");
    private static final Pattern NON_ALNUM = Pattern.compile("[^a-z0-9]+");
    // Android minSdkVersion is 24 without coreLibraryDesugaring, so avoid Java 9 `Set.of` (API 30+).
    private static final Set<String> NON_SECRET_META_PREFIXES = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "include", "has", "is", "use", "allow", "require", "enable", "show", "hide"
        ))
    );
    private static final Set<String> NON_SECRET_META_SUFFIXES = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "configured", "present", "enabled", "disabled", "count", "counts",
            "limit", "limits", "budget", "usage", "used", "rate", "price", "cost",
            "strategy", "mode", "status", "state", "source", "length", "size",
            "hint", "type", "name", "names", "title", "dir", "path", "window"
        ))
    );
    private static final String[][] SECRET_KEY_TARGETS = new String[][] {
        {"password"},
        {"passwd"},
        {"pwd"},
        {"token"},
        {"access", "token"},
        {"refresh", "token"},
        {"secret"},
        {"api", "key"},
        {"authorization"},
        {"cookie"},
        {"client", "secret"},
        {"private", "key"},
        {"bearer"},
    };
    private static final Set<String> EXEMPTIBLE_SECRET_COMPACTS = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList("token", "apikey", "secret", "clientsecret"))
    );
    private static final Set<String> SESSION_NON_SECRET_NEIGHBORS = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "id", "ids", "count", "counts", "mode", "state", "status", "name",
            "type", "title", "dir", "path", "label", "index", "list", "active",
            "parent", "child", "team", "sdk", "coordinator", "terminal", "browser",
            "target", "source"
        ))
    );
    private static final Set<String> BLOCKED_CONTENT_KEYS = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "prompt",
            "prompts",
            "messages",
            "messagecontent",
            "input",
            "output",
            "toolinput",
            "tooloutput",
            "filebody",
            "filecontent",
            "requestbody",
            "responsebody"
        ))
    );
    private static final Pattern SAFE_STEM = Pattern.compile("[^A-Za-z0-9._-]");

    private CogniaCrashPolicy() {}

    private static String normalizeKey(String key) {
        return key.replaceAll("[-_\\s]", "").toLowerCase(Locale.ROOT);
    }

    private static String[] splitKeyWords(String key) {
        String split = CAMEL_BOUNDARY.matcher(key.trim()).replaceAll("$1_$2");
        split = ACRONYM_BOUNDARY.matcher(split).replaceAll("$1_$2").toLowerCase(Locale.ROOT);
        String[] raw = NON_ALNUM.split(split);
        int count = 0;
        for (String w : raw) {
            if (!w.isEmpty()) count++;
        }
        String[] out = new String[count];
        int idx = 0;
        for (String w : raw) {
            if (!w.isEmpty()) out[idx++] = w;
        }
        return out;
    }

    private static boolean hasConsecutiveWords(String[] haystack, String[] needle) {
        if (needle.length == 0 || needle.length > haystack.length) {
            return false;
        }
        for (int i = 0; i <= haystack.length - needle.length; i++) {
            boolean ok = true;
            for (int j = 0; j < needle.length; j++) {
                if (!haystack[i + j].equals(needle[j])) {
                    ok = false;
                    break;
                }
            }
            if (ok) return true;
        }
        return false;
    }

    private static boolean containsWord(String[] words, String target) {
        for (String w : words) {
            if (target.equals(w)) return true;
        }
        return false;
    }

    private static boolean isMetaKey(String first, String last) {
        return NON_SECRET_META_PREFIXES.contains(first) || NON_SECRET_META_SUFFIXES.contains(last);
    }

    private static boolean isBlockedContentKey(String key) {
        return BLOCKED_CONTENT_KEYS.contains(normalizeKey(key));
    }

    private static boolean isCredentialKey(String key) {
        String[] words = splitKeyWords(key);
        if (words.length == 0) {
            return false;
        }
        StringBuilder compactBuilder = new StringBuilder();
        for (String w : words) {
            compactBuilder.append(w);
        }
        String compact = compactBuilder.toString();
        String first = words[0];
        String last = words[words.length - 1];

        for (String[] targetWords : SECRET_KEY_TARGETS) {
            StringBuilder targetCompactBuilder = new StringBuilder();
            for (String w : targetWords) {
                targetCompactBuilder.append(w);
            }
            String targetCompact = targetCompactBuilder.toString();

            if (compact.equals(targetCompact)) {
                return true;
            }
            if ("token".equals(targetCompact)) {
                if (!containsWord(words, "token")) {
                    continue;
                }
                if (isMetaKey(first, last)) {
                    continue;
                }
                return true;
            }

            boolean matchesSequence =
                hasConsecutiveWords(words, targetWords)
                || (targetWords.length == 1 && containsWord(words, targetWords[0]))
                || (targetCompact.length() >= 6
                    && (compact.endsWith(targetCompact) || compact.contains(targetCompact)));
            if (!matchesSequence) {
                continue;
            }
            // Metadata exemptions apply only to token/apiKey/secret/clientSecret,
            // never to password/passwd/authorization/cookie/privateKey/bearer.
            if (EXEMPTIBLE_SECRET_COMPACTS.contains(targetCompact) && isMetaKey(first, last)) {
                continue;
            }
            if (containsWord(words, "session")) {
                boolean onlySafeNeighbors = true;
                for (String w : words) {
                    if (!"session".equals(w) && !SESSION_NON_SECRET_NEIGHBORS.contains(w)) {
                        onlySafeNeighbors = false;
                        break;
                    }
                }
                if (onlySafeNeighbors) {
                    continue;
                }
            }
            return true;
        }
        return false;
    }

    static String redact(String value) {
        if (value == null || value.isEmpty()) {
            return value;
        }
        String redacted = PRIVATE_KEY_BLOCK.matcher(value).replaceAll("[REDACTED_CREDENTIAL]");
        redacted = AWS_KEY.matcher(redacted).replaceAll("[REDACTED_CREDENTIAL]");
        redacted = JWT.matcher(redacted).replaceAll("[REDACTED_CREDENTIAL]");
        redacted = PROVIDER_SECRET.matcher(redacted).replaceAll("[REDACTED_CREDENTIAL]");
        redacted = BEARER.matcher(redacted).replaceAll("[REDACTED_AUTHORIZATION]");
        redacted = URL_QUERY_SECRET.matcher(redacted).replaceAll("$1[REDACTED_CREDENTIAL]");
        redacted = URL_EMBEDDED_CREDENTIAL.matcher(redacted).replaceAll("$1[REDACTED_CREDENTIAL]@");
        redacted = CREDENTIAL_ASSIGNMENT.matcher(redacted).replaceAll("$1=[REDACTED_CREDENTIAL]");
        redacted = EMAIL.matcher(redacted).replaceAll("[REDACTED_EMAIL]");
        redacted = UNIX_HOME.matcher(redacted).replaceAll("/$1/[REDACTED_USER]/");
        return WINDOWS_HOME.matcher(redacted).replaceAll("C:\\\\Users\\\\[REDACTED_USER]\\\\");
    }

    /** Redact decoded strings and credential fields, leaving JSON escaping to the serializer. */
    static Object redactPayload(String payload) throws JSONException {
        String trimmed = payload.trim();
        if (trimmed.startsWith("{")) return redactValue(new JSONObject(payload), 0);
        if (trimmed.startsWith("[")) return redactValue(new JSONArray(payload), 0);
        return redact(payload);
    }

    private static Object redactValue(Object value, int depth) throws JSONException {
        if (value instanceof JSONObject) {
            if (depth >= MAX_REDACTION_DEPTH) {
                return "[REDACTED_CREDENTIAL]";
            }
            JSONObject object = (JSONObject) value;
            JSONObject result = new JSONObject();
            Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (isBlockedContentKey(key)) {
                    continue;
                }
                result.put(redact(key), isCredentialKey(key)
                    ? "[REDACTED_CREDENTIAL]" : redactValue(object.get(key), depth + 1));
            }
            return result;
        }
        if (value instanceof JSONArray) {
            if (depth >= MAX_REDACTION_DEPTH) {
                return "[REDACTED_CREDENTIAL]";
            }
            JSONArray array = (JSONArray) value;
            JSONArray result = new JSONArray();
            for (int i = 0; i < array.length(); i++) {
                result.put(redactValue(array.get(i), depth + 1));
            }
            return result;
        }
        return value instanceof String ? redact((String) value) : value;
    }

    static String safeStem(String value) {
        String source = value == null ? "" : value.trim();
        String stem = SAFE_STEM.matcher(source).replaceAll("_");
        if (stem.isEmpty() || stem.equals(".") || stem.equals("..")) {
            stem = "incident";
        }
        if (stem.length() > 80) {
            stem = stem.substring(0, 80);
        }
        return stem;
    }

    static String stableId(String source, String content) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] hash = digest.digest((source + "\n" + content).getBytes(StandardCharsets.UTF_8));
            StringBuilder result = new StringBuilder(32);
            for (int index = 0; index < 16; index += 1) {
                result.append(String.format(Locale.ROOT, "%02x", hash[index]));
            }
            return result.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 unavailable", impossible);
        }
    }
}
