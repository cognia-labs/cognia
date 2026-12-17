package com.cognia.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class CogniaCrashPolicyTest {
    @Test
    public void redactsCredentialsIdentityAndHomePaths() {
        String source = "Bearer abc.def email=user@example.com password=hunter2 /Users/alice/project "
            + "C:\\Users\\bob\\project";
        String redacted = CogniaCrashPolicy.redact(source);

        assertFalse(redacted.contains("abc.def"));
        assertFalse(redacted.contains("user@example.com"));
        assertFalse(redacted.contains("hunter2"));
        assertFalse(redacted.contains("alice"));
        assertFalse(redacted.contains("bob"));
        assertTrue(redacted.contains("[REDACTED_AUTHORIZATION]"));
        assertTrue(redacted.contains("[REDACTED_CREDENTIAL]"));
    }

    @Test
    public void redactsDecodedJsonWithoutChangingValueTypesOrEscaping() throws Exception {
        JSONObject nested = new JSONObject()
            .put("api_key", "sample")
            .put("home", "C:\\Users\\person\\project")
            .put("text", "example=\"keep\"");
        JSONObject input = new JSONObject().put("value", new org.json.JSONArray().put(nested))
            .put("count", 7).put("successful", false);
        Object payload = CogniaCrashPolicy.redactPayload(input.toString());
        JSONObject redacted = new JSONObject(payload.toString());
        JSONObject first = redacted.getJSONArray("value").getJSONObject(0);
        assertEquals("[REDACTED_CREDENTIAL]", first.getString("api_key"));
        assertEquals("C:\\Users\\[REDACTED_USER]\\project", first.getString("home"));
        assertEquals("example=\"keep\"", first.getString("text"));
        assertEquals(7, redacted.get("count"));
        assertEquals(false, redacted.get("successful"));
        assertEquals("password=[REDACTED_CREDENTIAL]", CogniaCrashPolicy.redactPayload("password=sample"));
    }

    @Test
    public void alignsWithV1PrivacyManifestForCompoundSecretKeysBlockedContentAndCredentials() throws Exception {
        JSONObject input = new JSONObject()
            .put("openaiApiKey", "raw-openai-key")
            .put("bearerToken", "tok-1")
            .put("userToken", "user-tok-1")
            .put("userPassword", "user-pw-1")
            .put("hashedPassword", "hash-pw-1")
            .put("issuerToken", "iss-tok-1")
            .put("privateKey", "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----")
            .put("sessionCookie", "sid=123")
            .put("prompt", "private user prompt")
            .put("toolOutput", "raw tool output")
            .put("maxTokens", 4096)
            .put("includeApiKey", false)
            .put("note", "leaked sk-abcdefghijklmnopqrstuvwxyz0123 and AKIAIOSFODNN7EXAMPLE");
        JSONObject redacted = new JSONObject(CogniaCrashPolicy.redactPayload(input.toString()).toString());
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("openaiApiKey"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("bearerToken"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("userToken"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("userPassword"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("hashedPassword"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("issuerToken"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("privateKey"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("sessionCookie"));
        assertFalse(redacted.has("prompt"));
        assertFalse(redacted.has("toolOutput"));
        assertEquals(4096, redacted.getInt("maxTokens"));
        assertEquals(false, redacted.getBoolean("includeApiKey"));
        assertFalse(redacted.getString("note").contains("sk-abcdefghijklmnopqrstuvwxyz0123"));
        assertFalse(redacted.getString("note").contains("AKIAIOSFODNN7EXAMPLE"));
    }

    @Test
    public void scopesMetadataExemptionsRedactsUrlSecretsAndFailsClosedPastMaxDepth() throws Exception {
        JSONObject deep = new JSONObject().put("password", "deep-secret");
        for (int i = 0; i < 18; i++) {
            deep = new JSONObject().put("child", deep);
        }
        JSONObject input = new JSONObject()
            .put("usePassword", "pw-1")
            .put("allowAuthorization", "auth-1")
            .put("passwordSource", "src-1")
            .put("cookieName", "sid-1")
            .put("privateKeySource", "pk-src")
            .put("APIKey", "acronym-key")
            .put("tokenCount", 42)
            .put("hasToken", true)
            .put("tokenPrice", 0.01)
            .put("url", "https://alice:hunter2@api.example.com/v1?key=AIzaSecret123&sig=abc123&ok=1")
            .put("deep", deep);

        JSONObject redacted = new JSONObject(CogniaCrashPolicy.redactPayload(input.toString()).toString());
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("usePassword"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("allowAuthorization"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("passwordSource"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("cookieName"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("privateKeySource"));
        assertEquals("[REDACTED_CREDENTIAL]", redacted.getString("APIKey"));
        assertEquals(42, redacted.getInt("tokenCount"));
        assertEquals(true, redacted.getBoolean("hasToken"));
        assertEquals(0.01, redacted.getDouble("tokenPrice"), 1e-6);
        assertEquals(
            "https://[REDACTED_CREDENTIAL]@api.example.com/v1?key=[REDACTED_CREDENTIAL]&sig=[REDACTED_CREDENTIAL]&ok=1",
            redacted.getString("url")
        );
        assertFalse(redacted.toString().contains("deep-secret"));

        JSONObject extra = new JSONObject()
            .put("pwd", "p-1")
            .put("dbPwd", "p-2")
            .put("cwd", "safe-dir")
            .put("oauth", "https://api.example.com/oauth?client_secret=oauth_sec_12345")
            .put(
                "assignments",
                "db_password=supersecret session_token=tok_12345 openai_api_key=k_12345 password=\"quoted_sec\" password=p@ssw0rd!123"
            );
        JSONObject extraRedacted = new JSONObject(
            CogniaCrashPolicy.redactPayload(extra.toString()).toString()
        );
        assertEquals("[REDACTED_CREDENTIAL]", extraRedacted.getString("pwd"));
        assertEquals("[REDACTED_CREDENTIAL]", extraRedacted.getString("dbPwd"));
        assertEquals("safe-dir", extraRedacted.getString("cwd"));
        assertEquals(
            "https://api.example.com/oauth?client_secret=[REDACTED_CREDENTIAL]",
            extraRedacted.getString("oauth")
        );
        String assignments = extraRedacted.getString("assignments");
        assertFalse(assignments.contains("supersecret"));
        assertFalse(assignments.contains("tok_12345"));
        assertFalse(assignments.contains("k_12345"));
        assertFalse(assignments.contains("quoted_sec"));
        assertFalse(assignments.contains("p@ssw0rd!123"));
    }

    @Test
    public void safeStemRejectsTraversalAndBoundsLength() {
        assertEquals("incident", CogniaCrashPolicy.safeStem(".."));
        assertEquals(".._report", CogniaCrashPolicy.safeStem("../report"));
        assertTrue(CogniaCrashPolicy.safeStem("x".repeat(200)).length() <= 80);
    }

    @Test
    public void stableIdIsDeterministicAndSourceScoped() {
        String first = CogniaCrashPolicy.stableId("acra", "payload");
        assertEquals(first, CogniaCrashPolicy.stableId("acra", "payload"));
        assertFalse(first.equals(CogniaCrashPolicy.stableId("exit-info", "payload")));
        assertEquals(32, first.length());
    }
}
