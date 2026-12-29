package dev.hedgetheapp.aichat.ui.cfaccess;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CfAccessGateTest {
    private static final String HOST = "ai-chat-app-worker-prod.taskfulness-sync.workers.dev";
    private static final String PROD = "https://" + HOST;
    private static final String STAGING = "https://ai-chat-app-worker-staging.taskfulness-sync.workers.dev";

    @Test public void productionMissing() {
        assertTrue(CfAccessGate.requiresSetup(PROD, false));
    }
    @Test public void stagingMissing() {
        assertFalse(CfAccessGate.requiresSetup(STAGING, false));
    }
    @Test public void productionConfigured() {
        assertFalse(CfAccessGate.requiresSetup(PROD, true));
    }
    @Test public void slashDoesNotChangeEitherDecision() {
        for (String base : new String[] {PROD, STAGING}) {
            for (boolean present : new boolean[] {true, false}) {
                assertEquals(CfAccessGate.requiresSetup(base, present),
                        CfAccessGate.requiresSetup(base + "/", present));
            }
        }
    }
    @Test public void comparesParsedCanonicalHostNotAnOriginSubstring() {
        String variant = "https://AI-CHAT-APP-WORKER-PROD.TASKFULNESS-SYNC.WORKERS.DEV:443/api/";
        assertEquals(HOST, CfAccessGate.targetHost(variant));
        assertTrue(CfAccessGate.requiresSetup(variant, false));
        assertFalse(CfAccessGate.requiresSetup(PROD + ".invalid/", false));
        assertFalse(CfAccessGate.requiresSetup(STAGING + "/" + HOST, false));
    }
}
