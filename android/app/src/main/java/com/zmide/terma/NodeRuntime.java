package com.zmide.terma;

import android.content.Context;
import android.util.Log;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;

final class NodeRuntime {
    private static boolean started;
    private static String token;
    private static volatile String failure;

    static {
        System.loadLibrary("terma-node-runtime");
        System.loadLibrary("node");
    }

    private NodeRuntime() {}

    static synchronized void start(Context context) throws Exception {
        if (started) return;
        File privateRoot = context.getFilesDir();
        File project = RuntimeAssets.prepare(context);
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        StringBuilder secret = new StringBuilder(64);
        for (byte value : random) secret.append(String.format("%02x", value & 0xff));
        token = secret.toString();
        File previousStatus = new File(privateRoot, "terma-node-port");
        String previousPort = previousStatus.isFile() && !Files.isSymbolicLink(previousStatus.toPath())
            && previousStatus.length() <= 6
            ? new String(Files.readAllBytes(previousStatus.toPath()), StandardCharsets.UTF_8).trim() : "";
        File auth = new File(privateRoot, "runtime-auth.json");
        try (FileOutputStream output = new FileOutputStream(auth)) {
            output.write(new JSONObject().put("token", token)
                .put("configurationSecret", RuntimeSecrets.configurationSecret(context))
                .put("previousPort", previousPort)
                .toString().getBytes(StandardCharsets.UTF_8));
        }
        for (String name : new String[]{"terma-node-port", "runtime-error"}) {
            File stale = new File(privateRoot, name);
            if (stale.exists() && !stale.delete()) throw new IllegalStateException("Cannot clear runtime status");
        }
        started = true;
        NodeUsbSerial usbSerial = NodeUsbSerial.create(context);
        new Thread(() -> {
            try {
                registerNodeDataDirPath(privateRoot.getAbsolutePath());
                int code = startNodeWithArguments(new String[]{
                    "node", new File(project, "main.cjs").getAbsolutePath(), privateRoot.getAbsolutePath()
                }, new File(project, "node_modules").getAbsolutePath(), BuildConfig.DEBUG, usbSerial);
                failure = "Node runtime exited (" + code + ")";
            } catch (Throwable error) {
                failure = "Node runtime could not start";
                Log.e("TermaNodeRuntime", failure, error);
            } finally {
                usbSerial.request("{\"action\":\"dispose\"}");
            }
        }, "terma-node-runtime").start();
    }

    static String token() { return token; }
    static String failure() { return failure; }
    private static native void registerNodeDataDirPath(String dataDir);
    private static native int startNodeWithArguments(String[] arguments, String modulesPath, boolean redirectOutputToLogcat, NodeUsbSerial usbSerial);
}
