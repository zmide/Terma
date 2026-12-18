package com.zmide.terma;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;

/** Separate test APK UID; intentionally uses only platform/Java classes. */
public class ShareFixtureActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if ("revoke".equals(getIntent().getStringExtra("mode"))) {
            revokeUriPermission(Uri.parse("content://com.zmide.terma.test.share/slow"), Intent.FLAG_GRANT_READ_URI_PERMISSION);
            finish();
            return;
        }
        try {
            for (String id : new String[]{"one", "two"}) {
                try (FileOutputStream output = new FileOutputStream(new File(getCacheDir(), "share-" + id + ".txt"))) {
                    output.write("Shared file 中文\n".getBytes(StandardCharsets.UTF_8));
                }
            }
        } catch (IOException error) { throw new IllegalStateException(error); }
        String mode = getIntent().getStringExtra("mode");
        if (mode == null) mode = "single";
        if ("text".equals(mode)) {
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setClassName("com.zmide.terma", "com.zmide.terma.MainActivity");
            share.setType("text/plain; charset=UTF-8");
            share.putExtra(Intent.EXTRA_TITLE, "Terma-share-url");
            share.putExtra(Intent.EXTRA_TEXT, "https://example.invalid/path?token=keep-as-text\nliteral <&>");
            share.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(share);
            finish();
            return;
        }
        Uri first = Uri.parse("content://com.zmide.terma.test.share/one");
        ArrayList<Uri> values = new ArrayList<>();
        switch (mode) {
            case "single": case "no-grant": values.add(first); break;
            case "multiple":
                values.add(first);
                values.add(Uri.parse("content://com.zmide.terma.test.share/two"));
                break;
            case "slow": values.add(Uri.parse("content://com.zmide.terma.test.share/slow")); break;
            case "open-wait":
                new File(getCacheDir(), "share-open-started").delete();
                new File(getCacheDir(), "share-open-cancelled").delete();
                values.add(Uri.parse("content://com.zmide.terma.test.share/open-wait"));
                break;
            case "many": for (int index=0; index<101; index++) values.add(first); break;
            case "invalid": values.add(Uri.parse("https://invalid.example/file.txt")); break;
            default: throw new IllegalArgumentException(mode);
        }
        Intent share = new Intent(values.size() > 1 ? Intent.ACTION_SEND_MULTIPLE : Intent.ACTION_SEND);
        share.setClassName("com.zmide.terma", "com.zmide.terma.MainActivity");
        share.setType("text/plain");
        share.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (!mode.equals("no-grant")) share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (values.size() > 1) share.putParcelableArrayListExtra(Intent.EXTRA_STREAM, values);
        else share.putExtra(Intent.EXTRA_STREAM, values.get(0));
        ClipData clip = ClipData.newRawUri("Synthetic file", values.get(0));
        for (int index=1; index<values.size(); index++) clip.addItem(new ClipData.Item(values.get(index)));
        share.setClipData(clip);
        startActivity(share);
        finish();
    }
}
