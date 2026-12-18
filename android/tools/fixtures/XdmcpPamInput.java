package com.zmide.terma.check;

import android.graphics.Rect;
import android.os.Bundle;
import android.view.KeyEvent;
import com.android.uiautomator.core.UiDevice;
import com.android.uiautomator.core.UiObject;
import com.android.uiautomator.core.UiSelector;
import com.android.uiautomator.testrunner.UiAutomatorTestCase;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.json.JSONObject;

/** Test-only shell UI automation. Never packaged in Terma or loaded by its runtime. */
public final class XdmcpPamInput extends UiAutomatorTestCase {
    public void testInput() throws Exception {
        String directory = getParams().getString("directory");
        assertTrue("Owned input directory required",
            directory != null && directory.matches("/data/local/tmp/terma-pam-[a-f0-9]{24}"));
        File file = new File(directory, "input.json");
        assertTrue("Owned input required", file.isFile() && file.length() <= 1024);
        byte[] bytes = Files.readAllBytes(file.toPath());
        JSONObject input;
        try { input = new JSONObject(new String(bytes, StandardCharsets.UTF_8)); }
        finally { java.util.Arrays.fill(bytes, (byte) 0); assertTrue("Input cleanup failed", file.delete()); }
        String text = input.getString("text");
        String receipt = input.getString("receipt");
        assertTrue("Input receipt required", receipt.matches("[a-f0-9]{32}"));
        assertTrue("Bounded synthetic input required", text.matches("[a-z0-9]{1,64}"));
        int x = input.getInt("x"), y = input.getInt("y");
        assertTrue("Remote point required", x > 0 && x < 1280 && y > 0 && y < 1024);
        UiObject surface = new UiObject(new UiSelector().packageName("com.zmide.terma")
            .descriptionMatches("^(X11 display|X11 显示)$"));
        assertTrue("Active native display required", surface.waitForExists(5000));
        Rect area = surface.getBounds();
        UiDevice device = getUiDevice();
        assertTrue("Native focus failed", device.click(area.left + x * area.width() / 1280,
            area.top + y * area.height() / 1024));
        sleep(150);
        assertTrue("Native display did not own keyboard focus", surface.isFocused());
        Bundle geometry = new Bundle();
        geometry.putString("pam_geometry", area.toShortString() + " point=" + x + "," + y);
        getAutomationSupport().sendStatus(2, geometry);
        // The generated password uses only lowercase hexadecimal. No clipboard,
        // log text, Intent extra, command argument or application bridge carries it.
        for (int i = 0; i < text.length(); i++) {
            char value = text.charAt(i);
            int code = value >= '0' && value <= '9'
                ? KeyEvent.KEYCODE_0 + value - '0' : KeyEvent.KEYCODE_A + value - 'a';
            assertTrue("Native key injection failed", device.pressKeyCode(code));
        }
        int count = text.length();
        text = null;
        input.remove("text");
        assertTrue("Native Enter failed", device.pressEnter());
        File result = new File(directory, "receipt.json");
        assertTrue("Input receipt must be new", result.createNewFile());
        Files.write(result.toPath(), new JSONObject().put("receipt", receipt)
            .put("count", count).toString().getBytes(StandardCharsets.UTF_8));
    }
}
