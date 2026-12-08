package com.dsh.monitor.plugin;

/**
 * Host-side plugin metadata & SemVer compatibility contract mirroring shared-protocol.
 */
public final class PluginContract {
    public static final String HOST_VERSION = "1.0.0";

    private PluginContract() {}

    public static int compareSemver(String a, String b) {
        int[] pa = parse(a);
        int[] pb = parse(b);
        for (int i = 0; i < 3; i++) {
            if (pa[i] > pb[i]) return 1;
            if (pa[i] < pb[i]) return -1;
        }
        return 0;
    }

    public static boolean isHostCompatible(String minHostVersion) {
        return compareSemver(HOST_VERSION, minHostVersion) >= 0;
    }

    private static int[] parse(String v) {
        int[] out = new int[]{0, 0, 0};
        if (v == null || v.isEmpty()) return out;
        String clean = v.startsWith("v") ? v.substring(1) : v;
        String[] parts = clean.split("\\.");
        for (int i = 0; i < Math.min(3, parts.length); i++) {
            try {
                out[i] = Integer.parseInt(parts[i].replaceAll("[^0-9].*$", ""));
            } catch (NumberFormatException ignored) {
                out[i] = 0;
            }
        }
        return out;
    }
}
