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
    private static final Pattern EMAIL = Pattern.compile(
        "(?i)(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}(?![A-Z0-9._%+-])"
    );
    private static final Pattern CREDENTIAL_ASSIGNMENT = Pattern.compile(
        "(?i)\\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|secret|private[_-]?key)\\b\\s*[:=]\\s*[^\\s,;\\\"']+"
    );
    private static final Pattern UNIX_HOME = Pattern.compile("/(Users|home)/[^/\\s]+/");
    private static final Pattern WINDOWS_HOME = Pattern.compile("(?i)[A-Z]:\\\\Users\\\\[^\\\\\\s]+\\\\");
    private static final Pattern CAMEL_BOUNDARY = Pattern.compile("([a-z0-9])([A-Z])");
    private static final Pattern NON_ALNUM = Pattern.compile("[^a-z0-9]+");
    // Android minSdkVersion is 24 without coreLibraryDesugaring, so avoid Java 9 `Set.of` (API 30+).
    private static final Set<String> NON_SECRET_META_PREFIXES = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList("include", "has", "is", "use", "allow", "require"))
    );
    private static final Set<String> NON_SECRET_META_SUFFIXES = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "configured", "present", "enabled", "count", "counts", "limit", "limits",
            "budget", "usage", "used", "strategy", "mode", "status", "state", "source",
            "length", "hint", "name"
        ))
    );
    private static final Pattern SECRET_KEY_SUFFIX = Pattern.compile(
        "(?:apikey|token|secret|password|passwd|privatekey|cookie|authorization|bearer)$"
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
        String split = CAMEL_BOUNDARY.matcher(key.trim()).replaceAll("$1_$2").toLowerCase(Locale.ROOT);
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

    private static boolean isBlockedContentKey(String key) {
        return BLOCKED_CONTENT_KEYS.contains(normalizeKey(key));
    }

    private static boolean isCredentialKey(String key) {
        String[] words = splitKeyWords(key);
        if (words.length == 0) {
            return false;
        }
        String first = words[0];
        String last = words[words.length - 1];
        // Whole-word checks ensure `userToken`, `userPassword`, `hashedPassword`,
        // and `issuerToken` are redacted rather than matching `use`/`has`/`is`.
        if (NON_SECRET_META_PREFIXES.contains(first) || NON_SECRET_META_SUFFIXES.contains(last)) {
            return false;
        }
        String normalized = normalizeKey(key);
        if (SECRET_KEY_SUFFIX.matcher(normalized).find()) {
            return true;
        }
        for (String w : words) {
            if ("password".equals(w) || "passwd".equals(w) || "secret".equals(w)) {
                return true;
            }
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
        redacted = EMAIL.matcher(redacted).replaceAll("[REDACTED_EMAIL]");
        redacted = CREDENTIAL_ASSIGNMENT.matcher(redacted).replaceAll("$1=[REDACTED_CREDENTIAL]");
        redacted = UNIX_HOME.matcher(redacted).replaceAll("/$1/[REDACTED_USER]/");
        return WINDOWS_HOME.matcher(redacted).replaceAll("C:\\\\Users\\\\[REDACTED_USER]\\\\");
    }

    /** Redact decoded strings and credential fields, leaving JSON escaping to the serializer. */
    static Object redactPayload(String payload) throws JSONException {
        String trimmed = payload.trim();
        if (trimmed.startsWith("{")) return redactValue(new JSONObject(payload));
        if (trimmed.startsWith("[")) return redactValue(new JSONArray(payload));
        return redact(payload);
    }

    private static Object redactValue(Object value) throws JSONException {
        if (value instanceof JSONObject) {
            JSONObject object = (JSONObject) value;
            JSONObject result = new JSONObject();
            Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (isBlockedContentKey(key)) {
                    continue;
                }
                result.put(redact(key), isCredentialKey(key)
                    ? "[REDACTED_CREDENTIAL]" : redactValue(object.get(key)));
            }
            return result;
        }
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value;
            JSONArray result = new JSONArray();
            for (int i = 0; i < array.length(); i++) result.put(redactValue(array.get(i)));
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
