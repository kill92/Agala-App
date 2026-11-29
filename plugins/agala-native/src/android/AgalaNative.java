package com.liad.agala;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.provider.MediaStore;
import android.speech.RecognizerIntent;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.io.File;

public class AgalaNative extends CordovaPlugin {
    private static final int REQ_SPEECH = 7421;
    private static final int REQ_AUDIO = 7422;
    private CallbackContext speechCb;
    private CallbackContext audioCb;
    private String audioLang = "he-IL";
    private static final int REQ_PHOTO = 7423;
    private static final int REQ_GALLERY = 7424;
    private static final int REQ_SCAN = 7425;
    private CallbackContext photoCb;
    private File photoFile;
    private LiveSpeech live;

    @Override
    public boolean execute(String action, final JSONArray args, final CallbackContext cb) throws JSONException {
        final Context ctx = cordova.getActivity().getApplicationContext();

        if ("init".equals(action)) {
            final int h = args.optInt(0, 23);
            final int m = args.optInt(1, 50);
            cordova.getThreadPool().execute(new Runnable() {
                public void run() {
                    try {
                        BackupCore.prefs(ctx).edit().putInt("hour", h).putInt("minute", m).apply();
                        BackupCore.schedule(ctx);
                        BackupCore.catchUp(ctx);
                        cb.success(BackupCore.info(ctx));
                    } catch (Exception e) {
                        cb.error(String.valueOf(e.getMessage()));
                    }
                }
            });
            return true;
        }

        if ("saveSnapshot".equals(action)) {
            final String json = args.optString(0, "");
            cordova.getThreadPool().execute(new Runnable() {
                public void run() {
                    try {
                        if (json.length() < 2) { cb.error("empty"); return; }
                        BackupCore.saveSnapshot(ctx, json);
                        cb.success();
                    } catch (Exception e) {
                        cb.error(String.valueOf(e.getMessage()));
                    }
                }
            });
            return true;
        }

        if ("backupNow".equals(action)) {
            cordova.getThreadPool().execute(new Runnable() {
                public void run() {
                    try {
                        String name = BackupCore.runBackup(ctx);
                        JSONObject o = new JSONObject();
                        o.put("name", name);
                        o.put("at", System.currentTimeMillis());
                        cb.success(o);
                    } catch (Exception e) {
                        cb.error(String.valueOf(e.getMessage()));
                    }
                }
            });
            return true;
        }

        if ("getBackupInfo".equals(action)) {
            cordova.getThreadPool().execute(new Runnable() {
                public void run() {
                    try {
                        cb.success(BackupCore.info(ctx));
                    } catch (Exception e) {
                        cb.error(String.valueOf(e.getMessage()));
                    }
                }
            });
            return true;
        }

        if ("isSpeechAvailable".equals(action)) {
            PackageManager pm = ctx.getPackageManager();
            boolean ok = !pm.queryIntentActivities(new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH), 0).isEmpty();
            cb.success(ok ? 1 : 0);
            return true;
        }

        if ("isLiveSpeechAvailable".equals(action)) {
            cb.success(LiveSpeech.available(ctx) ? 1 : 0);
            return true;
        }

        if ("startListening".equals(action)) {
            audioLang = args.optString(0, "he-IL");
            audioCb = cb;
            PluginResult keep = new PluginResult(PluginResult.Status.NO_RESULT);
            keep.setKeepCallback(true);
            cb.sendPluginResult(keep);
            if (cordova.hasPermission(Manifest.permission.RECORD_AUDIO)) {
                startLive();
            } else {
                cordova.requestPermission(this, REQ_AUDIO, Manifest.permission.RECORD_AUDIO);
            }
            return true;
        }

        if ("stopListening".equals(action) || "cancelListening".equals(action)) {
            final boolean stop = "stopListening".equals(action);
            cordova.getActivity().runOnUiThread(new Runnable() {
                public void run() {
                    if (live != null) { if (stop) live.stop(); else live.cancel(); }
                }
            });
            cb.success();
            return true;
        }

        if ("startSpeech".equals(action)) {
            String lang = args.optString(0, "he-IL");
            Intent it = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            it.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            it.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
            it.putExtra(RecognizerIntent.EXTRA_PROMPT, "מה להוסיף לרשימה?");
            it.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            speechCb = cb;
            try {
                cordova.startActivityForResult(this, it, REQ_SPEECH);
            } catch (ActivityNotFoundException e) {
                speechCb = null;
                cb.error("unavailable");
            }
            return true;
        }

        if ("takePhoto".equals(action)) {
            photoCb = cb;
            final Context fctx = ctx;
            // סורק מסמכים (זיהוי וחיתוך אוטומטי); אם לא זמין, המצלמה הרגילה
            DocScan.start(cordova.getActivity(), new DocScan.Launcher() {
                public void launch(IntentSender sender) throws Exception {
                    cordova.setActivityResultCallback(AgalaNative.this);
                    cordova.getActivity().startIntentSenderForResult(sender, REQ_SCAN, null, 0, 0, 0);
                }
            }, new Runnable() {
                public void run() { startCamera(fctx); }
            });
            return true;
        }

        if ("pickPhoto".equals(action)) {
            try {
                Intent it = new Intent(Intent.ACTION_GET_CONTENT);
                it.setType("image/*");
                it.addCategory(Intent.CATEGORY_OPENABLE);
                photoCb = cb;
                cordova.startActivityForResult(this, Intent.createChooser(it, "בחירת תמונה"), REQ_GALLERY);
            } catch (Exception e) {
                photoCb = null;
                cb.error("unavailable");
            }
            return true;
        }

        if ("openNotificationSettings".equals(action)) {
            Intent it = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            it.putExtra(Settings.EXTRA_APP_PACKAGE, ctx.getPackageName());
            return launch(it, cb);
        }

        if ("openExactAlarmSettings".equals(action)) {
            Intent it;
            if (Build.VERSION.SDK_INT >= 31) {
                it = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + ctx.getPackageName()));
            } else {
                it = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.getPackageName()));
            }
            return launch(it, cb);
        }

        if ("requestIgnoreBattery".equals(action)) {
            if (BackupCore.ignoringBattery(ctx)) { cb.success(); return true; }
            Intent it = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx.getPackageName()));
            try {
                cordova.getActivity().startActivity(it);
                cb.success();
            } catch (Exception e) {
                return launch(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS), cb);
            }
            return true;
        }

        return false;
    }

    private boolean launch(Intent it, CallbackContext cb) {
        try {
            cordova.getActivity().startActivity(it);
            cb.success();
        } catch (Exception e) {
            cb.error(String.valueOf(e.getMessage()));
        }
        return true;
    }

    private void startLive() {
        final CallbackContext c = audioCb;
        final String lang = audioLang;
        cordova.getActivity().runOnUiThread(new Runnable() {
            public void run() {
                if (live == null) live = new LiveSpeech(cordova.getActivity());
                live.start(lang, c);
            }
        });
    }

    @Override
    public void onRequestPermissionResult(int requestCode, String[] permissions, int[] grantResults) throws JSONException {
        if (requestCode != REQ_AUDIO) return;
        CallbackContext c = audioCb;
        if (c == null) return;
        if (grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            startLive();
        } else {
            audioCb = null;
            c.error("perm");
        }
    }

    private void startCamera(Context ctx) {
        CallbackContext cb = photoCb;
        try {
            File dir = new File(ctx.getCacheDir(), "agala-photo");
            if (!dir.exists()) dir.mkdirs();
            photoFile = new File(dir, "capture.jpg");
            if (photoFile.exists()) photoFile.delete();
            Uri uri = androidx.core.content.FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".agalaprovider", photoFile);
            Intent it = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            it.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            it.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            cordova.startActivityForResult(this, it, REQ_PHOTO);
        } catch (Exception e) {
            photoCb = null;
            if (cb != null) cb.error("unavailable");
        }
    }

    @Override
    public void onPause(boolean multitasking) {
        if (live != null) {
            final LiveSpeech l = live;
            cordova.getActivity().runOnUiThread(new Runnable() { public void run() { l.cancel(); } });
        }
    }

    @Override
    public void onDestroy() {
        if (live != null) live.cancel();
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, final Intent data) {
        if (requestCode == REQ_PHOTO || requestCode == REQ_GALLERY || requestCode == REQ_SCAN) {
            final CallbackContext cb = photoCb;
            photoCb = null;
            if (cb == null) return;
            if (resultCode != Activity.RESULT_OK) { cb.error("cancelled"); return; }
            final boolean cam = requestCode == REQ_PHOTO;
            final boolean scan = requestCode == REQ_SCAN;
            final File f = photoFile;
            final Context ctx = cordova.getActivity().getApplicationContext();
            cordova.getThreadPool().execute(new Runnable() {
                public void run() {
                    try {
                        Uri src = cam ? Uri.fromFile(f) : (scan ? DocScan.firstPage(data) : (data == null ? null : data.getData()));
                        if (src == null) { cb.error("nodata"); return; }
                        cb.success(PhotoUtil.toBase64(ctx, src, 1800, 85));
                        if (cam && f != null) f.delete();
                    } catch (Throwable e) {
                        cb.error("decode");
                    }
                }
            });
            return;
        }
        if (requestCode != REQ_SPEECH) return;
        CallbackContext cb = speechCb;
        speechCb = null;
        if (cb == null) return;
        if (resultCode == Activity.RESULT_OK && data != null) {
            ArrayList<String> r = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (r != null && !r.isEmpty()) { cb.success(r.get(0)); return; }
        }
        cb.error("cancelled");
    }
}
