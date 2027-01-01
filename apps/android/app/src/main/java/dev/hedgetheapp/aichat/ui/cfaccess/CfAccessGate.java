package dev.hedgetheapp.aichat.ui.cfaccess;

import java.net.URI;
import java.util.Locale;

/** Pure policy for the app's build-time API origin. No store or Android dependency. */
public final class CfAccessGate {
    private static final String PRODUCTION = "ai-chat-app-worker-prod.taskfulness-sync.workers.dev";

    private CfAccessGate() {}

    public static String targetHost(String apiBaseUrl) {
        String host = URI.create(apiBaseUrl).getHost();
        if (host == null) throw new IllegalArgumentException("API origin requires a host");
        return host.toLowerCase(Locale.ROOT);
    }

    public static boolean isProduction(String apiBaseUrl) {
        return isProduction(apiBaseUrl, PRODUCTION);
    }

    public static boolean requiresSetup(String apiBaseUrl, boolean hasCredentials) {
        return requiresSetup(apiBaseUrl, hasCredentials, PRODUCTION);
    }

    static boolean isProduction(String apiBaseUrl, String productionHost) {
        return productionHost.equals(targetHost(apiBaseUrl));
    }

    static boolean requiresSetup(String apiBaseUrl, boolean hasCredentials, String productionHost) {
        return isProduction(apiBaseUrl, productionHost) && !hasCredentials;
    }
}
