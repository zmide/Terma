package com.zmide.terma;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Wraps the existing Terma configuration master secret with this installation's Keystore key. */
final class RuntimeSecrets {
    private static final String ALIAS = "terma.configuration";
    private RuntimeSecrets() {}

    static String configurationSecret(Context context) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        AtomicFile wrapped = new AtomicFile(new File(context.getNoBackupFilesDir(), "configuration-secret"));
        if (!store.containsAlias(ALIAS)) {
            if (wrapped.getBaseFile().exists()) throw new IllegalStateException("Configuration key is unavailable");
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
            generator.generateKey();
        }
        SecretKey key = (SecretKey) store.getKey(ALIAS, null);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        if (wrapped.getBaseFile().exists()) {
            byte[] value = wrapped.readFully();
            if (value.length < 29 || value[0] != 1) throw new IllegalStateException("Invalid wrapped configuration key");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, Arrays.copyOfRange(value, 1, 13)));
            return new String(cipher.doFinal(Arrays.copyOfRange(value, 13, value.length)), StandardCharsets.UTF_8);
        }
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        String secret = android.util.Base64.encodeToString(random, android.util.Base64.NO_WRAP);
        Arrays.fill(random, (byte) 0);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] encrypted = cipher.doFinal(secret.getBytes(StandardCharsets.UTF_8));
        FileOutputStream output = wrapped.startWrite();
        try {
            output.write(1);
            output.write(cipher.getIV());
            output.write(encrypted);
            wrapped.finishWrite(output);
        } catch (Exception error) {
            wrapped.failWrite(output);
            throw error;
        }
        return secret;
    }
}
