package com.zmide.terma;

import android.content.Context;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.FileVisitResult;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import android.util.Log;

final class RuntimeAssets {
    private RuntimeAssets() {}

    static File prepare(Context context) throws IOException {
        String revision;
        try (BufferedReader input = new BufferedReader(new InputStreamReader(
                context.getAssets().open("runtime-version"), StandardCharsets.UTF_8))) {
            revision = input.readLine();
        }
        if (revision == null || !revision.matches("[a-f0-9]{64}")) throw new IOException("Invalid bundled runtime version");
        File project = new File(context.getFilesDir(), "runtime-" + revision.substring(0, 16));
        File marker = new File(project, ".ready");
        if (!marker.isFile()) {
            copy(context, "runtime", project);
            try (FileOutputStream output = new FileOutputStream(marker)) {
                output.write(revision.getBytes(StandardCharsets.UTF_8));
            }
        }
        discardOldRuntimes(context.getFilesDir(), project);
        return project;
    }

    private static void discardOldRuntimes(File root, File current) {
        File[] entries = root.listFiles();
        if (entries == null) return;
        for (File entry : entries) {
            if (entry.equals(current) || !entry.getName().matches("runtime-[a-f0-9]{16}")) continue;
            try {
                if (!entry.getCanonicalFile().equals(new File(root.getCanonicalFile(), entry.getName()))) continue;
                // walkFileTree does not follow symbolic links. Only immutable bundled
                // runtime folders are eligible; data and .ssh remain outside them.
                Files.walkFileTree(entry.toPath(), new SimpleFileVisitor<Path>() {
                    @Override public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                        Files.delete(file);
                        return FileVisitResult.CONTINUE;
                    }
                    @Override public FileVisitResult postVisitDirectory(Path directory, IOException failure) throws IOException {
                        if (failure != null) throw failure;
                        Files.delete(directory);
                        return FileVisitResult.CONTINUE;
                    }
                });
            } catch (IOException error) { Log.w("TermaRuntime", "Could not remove obsolete bundled runtime", error); }
        }
    }

    private static void copy(Context context, String asset, File destination) throws IOException {
        String[] children = context.getAssets().list(asset);
        if (children != null && children.length > 0) {
            if (!destination.isDirectory() && !destination.mkdirs()) throw new IOException("Cannot prepare local runtime directory");
            for (String child : children) {
                if (child.contains("/") || child.equals("..")) throw new IOException("Invalid runtime asset");
                copy(context, asset + "/" + child, new File(destination, child));
            }
        } else {
            try (InputStream input = context.getAssets().open(asset);
                 FileOutputStream output = new FileOutputStream(destination)) {
                byte[] buffer = new byte[32768];
                int count;
                while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            }
        }
    }
}
