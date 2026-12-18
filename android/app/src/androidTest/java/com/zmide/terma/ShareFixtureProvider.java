package com.zmide.terma;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.CancellationSignal;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/** Exposes only synthetic test files, with explicit Android read grants. */
public class ShareFixtureProvider extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "text/plain"; }
    private String index(Uri uri) {
        if (!"com.zmide.terma.test.share".equals(uri.getAuthority()) ||
                uri.getQuery() != null || uri.getFragment() != null) throw new IllegalArgumentException();
        String id = uri.getLastPathSegment();
        if (!"one".equals(id) && !"two".equals(id) && !"slow".equals(id) && !"open-wait".equals(id))
            throw new IllegalArgumentException();
        return id;
    }
    @Override public Cursor query(Uri uri, String[] projection, String selection,
            String[] selectionArgs, String sortOrder) {
        String id = index(uri);
        String name = id.equals("one") ? "Terma-share-fixture.txt" :
            id.equals("two") ? "Terma-share-中文.txt" :
            id.equals("open-wait") ? "Terma-share-open.txt" : "Terma-share-slow.bin";
        long size = id.equals("slow") ? 256L*1024*1024 : "Shared file 中文\n".getBytes(StandardCharsets.UTF_8).length;
        String[] columns = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        Object[] values = new Object[columns.length];
        for (int column=0; column<columns.length; column++) {
            if (columns[column].equals(OpenableColumns.DISPLAY_NAME)) values[column] = name;
            else if (columns[column].equals(OpenableColumns.SIZE)) values[column] = size;
        }
        MatrixCursor cursor = new MatrixCursor(columns);
        cursor.addRow(values);
        return cursor;
    }
    @Override public AssetFileDescriptor openTypedAssetFile(Uri uri, String mimeType,
            android.os.Bundle options, CancellationSignal signal) throws java.io.FileNotFoundException {
        if ("open-wait".equals(index(uri))) return openAssetFile(uri, "r", signal);
        return super.openTypedAssetFile(uri, mimeType, options, signal);
    }
    @Override public AssetFileDescriptor openAssetFile(Uri uri, String mode, CancellationSignal signal)
            throws java.io.FileNotFoundException {
        if (!"open-wait".equals(index(uri))) return super.openAssetFile(uri, mode, signal);
        if (!"r".equals(mode) || signal == null) throw new IllegalArgumentException();
        java.util.concurrent.CountDownLatch cancelled = new java.util.concurrent.CountDownLatch(1);
        signal.setOnCancelListener(cancelled::countDown);
        try {
            new File(getContext().getCacheDir(), "share-open-started").createNewFile();
            if (!cancelled.await(10, java.util.concurrent.TimeUnit.SECONDS))
                throw new java.io.FileNotFoundException("Cancellation did not arrive");
            new File(getContext().getCacheDir(), "share-open-cancelled").createNewFile();
            signal.throwIfCanceled();
            throw new IllegalStateException("Cancelled source was opened");
        } catch (IOException error) { throw new java.io.FileNotFoundException(error.getMessage()); }
        catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new java.io.FileNotFoundException("Interrupted test source");
        } finally { signal.setOnCancelListener(null); }
    }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws java.io.FileNotFoundException {
        if (!mode.equals("r")) throw new IllegalArgumentException();
        String id = index(uri);
        if (!id.equals("slow")) return ParcelFileDescriptor.open(new File(getContext().getCacheDir(),
            "share-" + id + ".txt"), ParcelFileDescriptor.MODE_READ_ONLY);
        final ParcelFileDescriptor[] pipe;
        try { pipe = ParcelFileDescriptor.createPipe(); }
        catch (IOException error) { throw new IllegalStateException(error); }
        new Thread(() -> {
            try (ParcelFileDescriptor.AutoCloseOutputStream output = new ParcelFileDescriptor.AutoCloseOutputStream(pipe[1])) {
                byte[] block = new byte[512*1024];
                for (int index=0; index<512; index++) { output.write(block); Thread.sleep(50); }
            } catch (IOException expected) {
                // The receiver stops the copy by closing its pipe.
            } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
        }, "share-test-source").start();
        return pipe[0];
    }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
    @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
}
