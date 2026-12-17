package com.cognia.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class CogniaSystemChromePluginTest {
    @Test
    public void parsesSixAndEightDigitHexColors() {
        assertEquals(Integer.valueOf(0xFFFFFFFF), CogniaSystemChromePlugin.parseHexColor("#ffffff"));
        assertEquals(Integer.valueOf(0xFF01061E), CogniaSystemChromePlugin.parseHexColor(" #01061E "));
        assertEquals(Integer.valueOf(0x801A2B3C), CogniaSystemChromePlugin.parseHexColor("#801a2B3c"));
    }

    @Test
    public void rejectsMalformedColorStrings() {
        for (String bad : new String[] { null, "", "   ", "#fff", "ffffff", "#1234567", "#gggggg", "white" }) {
            assertNull("expected null for " + bad, CogniaSystemChromePlugin.parseHexColor(bad));
        }
    }
}
