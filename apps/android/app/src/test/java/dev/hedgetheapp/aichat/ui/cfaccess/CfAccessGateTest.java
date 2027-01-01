package dev.hedgetheapp.aichat.ui.cfaccess;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Locale;
import org.junit.Test;

public class CfAccessGateTest {
    private static final String HOST = "production.example.invalid";
    private static final String PROD = "https://" + HOST;
    private static final String STAGING = "https://staging.example.invalid";

    @Test public void productionMissing() {
        assertTrue(CfAccessGate.requiresSetup(PROD, false, HOST));
    }
    @Test public void stagingMissing() {
        assertFalse(CfAccessGate.requiresSetup(STAGING, false, HOST));
    }
    @Test public void productionConfigured() {
        assertFalse(CfAccessGate.requiresSetup(PROD, true, HOST));
    }
    @Test public void slashDoesNotChangeEitherDecision() {
        for (String base : new String[] {PROD, STAGING}) {
            for (boolean present : new boolean[] {true, false}) {
                assertEquals(CfAccessGate.requiresSetup(base, present, HOST),
                        CfAccessGate.requiresSetup(base + "/", present, HOST));
            }
        }
    }
    @Test public void comparesParsedCanonicalHostNotAnOriginSubstring() {
        String variant = "https://" + HOST.toUpperCase(Locale.ROOT) + ":443/api/";
        assertEquals(HOST, CfAccessGate.targetHost(variant));
        assertTrue(CfAccessGate.requiresSetup(variant, false, HOST));
        assertFalse(CfAccessGate.requiresSetup(PROD + ".invalid/", false, HOST));
        assertFalse(CfAccessGate.requiresSetup(STAGING + "/" + HOST, false, HOST));
    }
    @Test public void publicGateDoesNotTreatDummyOriginAsProduction() {
        assertFalse(CfAccessGate.isProduction(PROD));
        assertFalse(CfAccessGate.requiresSetup(PROD, false));
    }
}
