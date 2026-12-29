/**
 * MainActivity
 *
 * The app itself: a WebView loading VaultTV, plus the native capabilities the
 * web layer cannot reach on its own. Exposes window.vaulttvBridge to
 * JavaScript for launching native players, casting and picking folders, and
 * injects the D-pad spatial navigation that makes the web UI usable from a TV
 * remote.
 *
 * Two user agent flags are set and they are not interchangeable. VaultTV-App
 * marks every native WebView including phones, while VaultTV-FireTV is only
 * set on real TV hardware. The phone app is therefore not FireTV and uses the
 * web player.
 */

package app.vaulttv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.UiModeManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.KeyEvent;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ProgressBar;
import androidx.documentfile.provider.DocumentFile;
import org.json.JSONObject;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {

    // ── Change this to your VaultTV URL ──────────────────────────────────
    // Option A: hosted URL (works anywhere, companion via LAN for local files)
    // Set per build type in build.gradle: the real app loads production, the
    // beta loads the preview deployment. Hardcoding it here meant the URL had
    // to be edited and reverted around every test.
    private static final String VAULTTV_URL = BuildConfig.VAULTTV_URL;
    // Option B: LAN dev server (same network as host machine)
    // private static final String VAULTTV_URL = "http://192.168.1.232:5174";
    // ─────────────────────────────────────────────────────────────────────

    // ── Spatial navigation JS ─────────────────────────────────────────────
    // Spatial nav — injected on every page load and after OAuth return.
    // window.__snav guards against duplicate keydown listeners, but CSS and
    // MutationObserver are idempotent and safe to re-run.
    private static final String SPATIAL_NAV_JS = "(function(){"

        // ── Focus-highlight CSS (injected once, survives theme changes) ────────
        + "if(!window.__snavCss){"
        +   "window.__snavCss=true;"
        +   "var st=document.createElement('style');st.id='snav-style';"
        // Visible purple outline on EVERY element type in every theme
        +   "st.textContent="
        +     "'.snav-focused{"
        +       "outline:4px solid #7c3aed!important;"
        +       "outline-offset:2px!important;"
        +       "box-shadow:0 0 0 4px rgba(124,58,237,0.4)!important;"
        +       "border-radius:4px!important;"
        +       "position:relative!important;"
        +       "z-index:9999!important;"
        +     "}';"
        +   "document.head.appendChild(st);"
        + "}"

        // Only install the keydown listener once
        + "if(window.__snav)return;"
        + "window.__snav=true;"

        // ── Selector: everything a user might want to activate ─────────────────
        // Note: does NOT use offsetParent check — that excludes position:fixed
        // elements (sidebar, player controls, top nav) which are always visible.
        + "var SEL='button:not([disabled]),a[href],[data-card],[data-ep-btn],"
        +         "input:not([disabled]),select:not([disabled]),[tabindex=\"0\"]';"

        // ── Visibility: use viewport bounds, not offsetParent ─────────────────
        // offsetParent===null for position:fixed elements even when fully visible.
        + "function isVisible(el){"
        +   "if(el.disabled)return false;"
        +   "var r=el.getBoundingClientRect();"
        +   "return r.width>0&&r.height>0"
        +     "&&r.bottom>0&&r.top<window.innerHeight"
        +     "&&r.right>0&&r.left<window.innerWidth;"
        + "}"

        + "function visEls(scope){"
        +   "var root=scope||document;"
        +   "return Array.from(root.querySelectorAll(SEL)).filter(isVisible);"
        + "}"

        // ── Stamp tabindex on data-card elements ──────────────────────────────
        + "function stamp(){"
        +   "document.querySelectorAll('[data-card]').forEach(function(el){"
        +     "if(!el.hasAttribute('tabindex'))el.setAttribute('tabindex','0');"
        +   "});"
        + "}"

        // ── Focus an element and mark it ──────────────────────────────────────
        + "function doFocus(el){"
        +   "document.querySelectorAll('.snav-focused').forEach(function(e){"
        +     "e.classList.remove('snav-focused');"
        +   "});"
        +   "el.focus({preventScroll:true});"
        +   "el.classList.add('snav-focused');"
        +   "el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'smooth'});"
        + "}"

        // ── Detect the active modal/overlay scope ─────────────────────────────
        // If a full-screen overlay (player, settings panel, dialog) is open,
        // lock D-pad focus inside it so the background page is unaffected.
        // Only check [role=dialog] — the old querySelectorAll('*')+getComputedStyle
        // scan was O(N elements) per keypress and froze FireTV on large grids.
        // Video player is a separate Activity so it never appears in this WebView.
        + "function getScope(){"
        +   "var dlg=document.querySelector('[role=dialog]');"
        +   "if(dlg&&isVisible(dlg))return dlg;"
        +   "return null;"
        + "}"

        // ── Strict beam-based move ────────────────────────────────────────────
        // Up/down: candidates MUST have horizontal pixel overlap with current.
        // Left/right: candidates MUST have vertical pixel overlap with current.
        // If nothing in the beam, scroll instead of jumping sideways.
        + "function move(dir){"
        +   "var cur=document.activeElement;"
        +   "var noFocus=!cur||cur===document.body||cur===document.documentElement;"

        // ── Episode row: Right → action buttons, Left → row body ──────────────
        // Use hasAttribute instead of closest() — more reliable on older WebView.
        // cur has data-card  → it IS the row body
        // cur has data-ep-btn → it IS one of the action buttons
        +   "if((dir==='right'||dir==='left')&&cur&&cur.hasAttribute){"
        +     "var isRowBody=cur.hasAttribute('data-card');"
        +     "var isEpBtn=cur.hasAttribute('data-ep-btn');"
        +     "if(isRowBody||isEpBtn){"
        // Walk up to find the container that holds both body and buttons
        +       "var epContainer=isRowBody?cur.parentElement:(cur.parentElement&&cur.parentElement.parentElement);"
        +       "var epBtns=epContainer?Array.from(epContainer.querySelectorAll('[data-ep-btn]')):[];"
        +       "var epBody=epContainer?epContainer.querySelector('[data-card]'):null;"
        // Only do episode-row handling if buttons actually exist (Detail page).
        // Grid cards (Library/Browse) have no ep-btns — fall through to beam.
        +       "if(isEpBtn||epBtns.length){"
        +         "if(dir==='right'){"
        +           "if(isRowBody&&epBtns.length){doFocus(epBtns[0]);return;}"
        +           "if(isEpBtn){"
        +             "var nb=epBtns[epBtns.indexOf(cur)+1];"
        +             "if(nb){doFocus(nb);return;}"
        +           "}"
        +         "}else{"
        +           "if(isRowBody)return;"
        +           "var pb=epBtns[epBtns.indexOf(cur)-1];"
        +           "if(pb){doFocus(pb);return;}"
        +           "if(epBody){doFocus(epBody);return;}"
        +         "}"
        +         "return;"
        +       "}"
        +     "}"
        +   "}"

        +   "var scope=getScope();"
        +   "var els=visEls(scope);"
        // If scope found but current element is outside it, reset focus inside
        +   "if(scope&&cur&&!scope.contains(cur)){"
        +     "if(els.length)doFocus(els[0]);"
        +     "return;"
        +   "}"
        +   "if(noFocus){"
        +     "var mainEls=els.filter(function(el){return !el.hasAttribute('data-sidebar-trigger');});"
        +     "if(mainEls.length){doFocus(mainEls[0]);return;}"
        +     "if(els.length)doFocus(els[0]);"  // last resort: nothing else visible
        +     "return;"
        +   "}"
        +   "var cr=cur.getBoundingClientRect();"
        +   "var cands=[];"
        +   "els.forEach(function(el){"
        +     "if(el===cur)return;"
        +     "var r=el.getBoundingClientRect();"
        +     "var d,overlap;"
        +     "if(dir==='down'){"
        +       "if(r.top<cr.bottom-5)return;"   // not below
        +       "overlap=Math.min(r.right,cr.right)-Math.max(r.left,cr.left);"
        +       "if(overlap<=2)return;"           // not in horizontal beam
        +       "d=r.top-cr.bottom;"
        +     "}else if(dir==='up'){"
        +       "if(r.bottom>cr.top+5)return;"   // not above
        +       "overlap=Math.min(r.right,cr.right)-Math.max(r.left,cr.left);"
        +       "if(overlap<=2)return;"
        +       "d=cr.top-r.bottom;"
        +     "}else if(dir==='right'){"
        +       "if(r.left<cr.right-5)return;"   // not to the right
        +       "overlap=Math.min(r.bottom,cr.bottom)-Math.max(r.top,cr.top);"
        +       "if(overlap<=2)return;"           // not in vertical beam
        +       "d=r.left-cr.right;"
        +     "}else{"                            // left
        +       "if(r.right>cr.left+5)return;"   // not to the left
        +       "overlap=Math.min(r.bottom,cr.bottom)-Math.max(r.top,cr.top);"
        +       "if(overlap<=2)return;"
        +       "d=cr.left-r.right;"
        +     "}"
        +     "if(d<0)d=0;"
        +     "cands.push({el:el,d:d});"
        +   "});"
        +   "cands.sort(function(a,b){return a.d-b.d;});"
        +   "if(cands.length){doFocus(cands[0].el);return;}"
        // Left/right: no fallback — never jump to a different row.
        +   "if(dir==='left'||dir==='right')return;"
        // Up/down: fall back to nearest in direction ignoring overlap.
        // Needed when nav links don't horizontally overlap with content cards.
        +   "var fallback=[];"
        +   "els.forEach(function(el){"
        +     "if(el===cur)return;"
        +     "var r=el.getBoundingClientRect();"
        +     "var inDir=false;"
        +     "if(dir==='down'&&r.top>=cr.bottom-5)inDir=true;"
        +     "else if(dir==='up'&&r.bottom<=cr.top+5)inDir=true;"
        +     "if(!inDir)return;"
        +     "var cx1=(cr.left+cr.right)/2,cy1=(cr.top+cr.bottom)/2;"
        +     "var cx2=(r.left+r.right)/2,cy2=(r.top+r.bottom)/2;"
        +     "var dist=Math.sqrt((cx2-cx1)*(cx2-cx1)+(cy2-cy1)*(cy2-cy1));"
        +     "fallback.push({el:el,d:dist});"
        +   "});"
        +   "fallback.sort(function(a,b){return a.d-b.d;});"
        +   "if(fallback.length){doFocus(fallback[0].el);return;}"
        // Still nothing in viewport — look for elements just off-screen in the
        // direction of travel (up to 4 viewport-heights away), scroll to the
        // nearest one and focus it once it's visible.
        +   "var allOffscreen=Array.from((scope||document).querySelectorAll(SEL));"
        +   "var scrollCands=[];"
        +   "allOffscreen.forEach(function(el){"
        +     "if(el===cur)return;"
        +     "var r=el.getBoundingClientRect();"
        +     "if(r.width<=0||r.height<=0)return;"
        +     "var inDir=false;"
        +     "if(dir==='down'&&r.top>=window.innerHeight&&r.top<window.innerHeight*5)inDir=true;"
        +     "else if(dir==='up'&&r.bottom<=0&&r.bottom>-window.innerHeight*5)inDir=true;"
        +     "if(!inDir)return;"
        +     "var cx1=(cr.left+cr.right)/2,cy1=(cr.top+cr.bottom)/2;"
        +     "var cx2=(r.left+r.right)/2,cy2=(r.top+r.bottom)/2;"
        +     "var dist=Math.sqrt((cx2-cx1)*(cx2-cx1)+(cy2-cy1)*(cy2-cy1));"
        +     "scrollCands.push({el:el,dist:dist});"
        +   "});"
        +   "scrollCands.sort(function(a,b){return a.dist-b.dist;});"
        +   "if(scrollCands.length){"
        +     "scrollCands[0].el.scrollIntoView({block:'nearest',behavior:'smooth'});"
        +     "setTimeout(function(){doFocus(scrollCands[0].el);},320);"
        +     "return;"
        +   "}"
        // Absolute last resort — just scroll
        +   "var scroller=document.querySelector('main')||document.scrollingElement;"
        +   "if(dir==='down')scroller.scrollTop+=160;"
        +   "else if(dir==='up')scroller.scrollTop-=160;"
        + "}"

        // ── Keydown handler ───────────────────────────────────────────────────
        + "document.addEventListener('keydown',function(e){"
        +   "var tag=(document.activeElement||{}).tagName||'';"
        +   "var isText=tag==='TEXTAREA'||(tag==='INPUT'"
        +     "&&!/checkbox|radio|submit|button/i.test((document.activeElement||{}).type||''));"
        +   "var k=e.keyCode;"
        // FireTV remote: DPAD_DOWN=40,227  DPAD_UP=38,226  DPAD_RIGHT=39,228  DPAD_LEFT=37,225
        +   "var dir=k===40||k===227?'down':k===38||k===226?'up'"
        +            ":k===39||k===228?'right':k===37||k===225?'left':null;"
        +   "if(isText&&(dir==='left'||dir==='right'))return;"
        +   "if(dir){e.preventDefault();e.stopPropagation();move(dir);return;}"
        // SELECT/ENTER: click the focused element.
        // Guard: ignore for 600ms after returning from native player — old-gen FireTV
        // Stick's Back keyup bleeds into WebView and triggers click on focused element.
        +   "if((k===13||k===23)&&!isText){"
        +     "if(window.__playerReturn&&Date.now()-window.__playerReturn<600)return;"
        +     "var el=document.activeElement;"
        +     "if(el&&el!==document.body){el.click();e.preventDefault();e.stopPropagation();}"
        +   "}"
        + "},true);"

        // ── MutationObserver: stamp new cards + restore focus if lost ─────────
        + "var _lastFocused=null;"
        + "var _restoreTimer=null;"
        + "new MutationObserver(function(){"
        +   "stamp();"
        +   "var sb=document.querySelector('.sidebar-root,[data-sidebar-trigger]');"
        // Track focus if on a real element; cancel any pending restore.
        // Never save sidebar elements as _lastFocused — they steal focus on navigation.
        +   "var cur=document.activeElement;"
        +   "if(cur&&cur!==document.body&&cur!==document.documentElement){"
        +     "if(!sb||!sb.contains(cur)){_lastFocused=cur;}"
        +     "if(_restoreTimer){clearTimeout(_restoreTimer);_restoreTimer=null;}"
        +   "}else if(_lastFocused&&isVisible(_lastFocused)){"
        // Don't restore to sidebar — it would open the sidebar on every navigation.
        +     "if(sb&&sb.contains(_lastFocused)){_lastFocused=null;}"
        +     "else{"
        // Debounce 150ms: React briefly drops focus to body during re-renders.
        +       "if(_restoreTimer)clearTimeout(_restoreTimer);"
        +       "_restoreTimer=setTimeout(function(){"
        +         "_restoreTimer=null;"
        +         "var cur2=document.activeElement;"
        +         "if(cur2===document.body||cur2===document.documentElement){"
        +           "_lastFocused.classList.add('snav-focused');"
        +           "_lastFocused.focus({preventScroll:true});"
        +         "}"
        +       "},150);"
        +     "}"
        +   "}"
        + "}).observe(document.body,{childList:true,subtree:true,attributes:false});"

        + "stamp();"

        // Initial focus: skip sidebar, land on first main content item.
        + "setTimeout(function(){"
        +   "var sb=document.querySelector('.sidebar-root,[data-sidebar-trigger]');"
        +   "var all=visEls(null).filter(function(el){return !sb||!sb.contains(el);});"
        +   "if(!all.length)all=visEls(null);"
        +   "if(all.length){doFocus(all[0]);_lastFocused=all[0];}"
        + "},1000);"

        + "})();";
    // ─────────────────────────────────────────────────────────────────────

    private WebView webView;
    private ProgressBar progressBar;
    private CastController castController;
    private volatile boolean backHandledByWeb = false;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private static final int REQUEST_PLAY_VIDEO      = 42;
    private static final int REQUEST_PICK_ROM_FOLDER = 43;

    // ── Local ROM library (on-device, separate from the Media Server's
    //    network-hosted ROM support in GamesLibraryCard.jsx) ─────────────────
    // Same extension→platform mapping as server/index.js's ROM_PLATFORMS —
    // kept in sync manually since Java and Node can't share a source file here.
    // core names are omitted: RetroArch on Android auto-selects/prompts for a
    // core per content type rather than needing an exact core path like the
    // desktop -L flag does.
    private static final java.util.Map<String, String> ROM_PLATFORMS = new java.util.HashMap<String, String>() {{
        put("nes", "NES"); put("sfc", "SNES"); put("smc", "SNES");
        put("n64", "N64"); put("z64", "N64"); put("v64", "N64");
        put("gb", "Game Boy"); put("gbc", "Game Boy Color"); put("gba", "Game Boy Advance");
        put("md", "Genesis"); put("gen", "Genesis"); put("smd", "Genesis"); put("bin", "Genesis");
        put("cue", "PlayStation"); put("chd", "PlayStation"); put("pbp", "PlayStation");
        put("a26", "Atari 2600");
    }};

    // ── JavaScript bridge ────────────────────────────────────────────────────
    public class VaultTVBridge {

        /** Called by web when back button is consumed by the JS layer */
        @JavascriptInterface
        public void backHandled() {
            backHandledByWeb = true;
        }

        /** Called by the Exit VaultTV button to close the app */
        @JavascriptInterface
        public void exitApp() {
            mainHandler.post(() -> finishAndRemoveTask());
        }

        /**
         * Called by the web app to launch the native ExoPlayer.
         * Runs on a background thread — post to main thread before starting Activity.
         *
         * @param url          Stream URL (HLS, MP4, etc.)
         * @param title        Title shown in recents / task switcher
         * @param startTimeSec Resume position in seconds (0 = from start)
         * @param subtitleUrl  Optional external subtitle URL (VTT/SRT); empty string = none
         */
        @JavascriptInterface
        public void playVideo(String url, String title, double startTimeSec, String subtitleUrl) {
            mainHandler.post(() -> {
                // Always try ExoPlayer first — hardware decode where supported.
                // If ExoPlayer signals RESULT_RETRY_VLC (unsupported audio codec),
                // onActivityResult silently relaunches with VLC.
                Intent intent = new Intent(MainActivity.this, PlayerActivity.class);
                intent.putExtra("url",           url);
                intent.putExtra("title",         title);
                intent.putExtra("start_time_ms", (long)(startTimeSec * 1000));
                intent.putExtra("subtitle_url",  subtitleUrl != null ? subtitleUrl : "");
                //noinspection deprecation
                startActivityForResult(intent, REQUEST_PLAY_VIDEO);
            });
        }

        /** Launch VLC directly — bypasses ExoPlayer entirely. Used when user wants
         *  audio delay control or encounters A/V sync issues in ExoPlayer. */
        @JavascriptInterface
        public void playVideoVlc(String url, String title, double startTimeSec) {
            mainHandler.post(() -> {
                Intent intent = new Intent(MainActivity.this, VlcPlayerActivity.class);
                intent.putExtra("url",           url);
                intent.putExtra("title",         title);
                intent.putExtra("start_time_ms", (long)(startTimeSec * 1000));
                //noinspection deprecation
                startActivityForResult(intent, REQUEST_PLAY_VIDEO);
            });
        }

        // ── Cast ─────────────────────────────────────────────────────────────
        // The web layer's own Cast paths (chrome.cast / video.remote) don't
        // exist inside a WebView, so these bridge straight to the native SDK.
        // See CastController for the full reasoning.

        /** True when Play services exist AND at least one cast device is visible. */
        @JavascriptInterface
        public boolean isCastAvailable() {
            return castController != null && castController.isAvailable();
        }

        /** Cast a URL. Opens the device picker first if nothing is connected yet. */
        @JavascriptInterface
        public void castVideo(String url, String title, String poster, String contentType, double startTimeSec) {
            if (castController != null) castController.castVideo(url, title, poster, contentType, startTimeSec);
        }

        @JavascriptInterface
        public void castStop() { if (castController != null) castController.stop(); }

        @JavascriptInterface
        public void castPlayPause() { if (castController != null) castController.playPause(); }

        @JavascriptInterface
        public void castSeek(double sec) { if (castController != null) castController.seek(sec); }

        /** Returns true if either MX Player variant (Pro or Free) is installed —
         *  used by Settings to only show the MX Player option when it'd actually work. */
        @JavascriptInterface
        public boolean isMxPlayerInstalled() {
            for (String pkg : new String[]{ "com.mxtech.videoplayer.pro", "com.mxtech.videoplayer.ad" }) {
                if (getPackageManager().getLaunchIntentForPackage(pkg) != null) return true;
            }
            return false;
        }

        /**
         * Launch the external MX Player app using its documented third-party
         * integration API (sites.google.com/site/mxvpen/api) — the same
         * result-based contract Jellyfin's Android app uses, NOT a loose
         * fire-and-forget handoff. return_result=true makes MX Player call
         * back into onActivityResult with position/duration/end_by extras
         * when it exits, exactly like our own PlayerActivity/VlcPlayerActivity
         * do, so Back reliably returns to VaultTV in one press and resume
         * position is something WE track, not something MX Player has to
         * remember on its own (that inconsistency is what this replaces).
         *
         * Tries the Pro package first, then Free, since either may be
         * installed; if neither is, falls back to ExoPlayer rather than
         * dead-ending on a Play Store redirect mid-playback.
         *
         * @param subtitleUrls   JSON array string of subtitle URLs (non-blob, direct HTTP only)
         * @param subtitleLabels JSON array string of matching labels, same length/order
         */
        /**
         * Launch Vimu Media Player.
         *
         * Vimu is built for televisions rather than adapted to them, and handles
         * container and codec combinations the bundled players refuse, so it is
         * offered alongside them rather than as a fallback.
         *
         * Its intent extras differ from MX Player's: forcename carries the title
         * and forcedirect asks it not to re-probe a URL the server already
         * resolved. Subtitles are passed as a single URL, since Vimu takes one
         * rather than MX Player's parallel arrays.
         */
        @JavascriptInterface
        public void playVideoVimu(String url, String title, double startTimeSec, String subtitleUrl) {
            mainHandler.post(() -> {
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(Uri.parse(url), "video/*");
                intent.putExtra("forcename",   title);
                intent.putExtra("forcedirect", true);
                intent.putExtra("forceresume", startTimeSec > 0);
                if (startTimeSec > 0) intent.putExtra("position", (int)(startTimeSec * 1000));
                if (subtitleUrl != null && !subtitleUrl.isEmpty() && !subtitleUrl.startsWith("blob:")) {
                    intent.putExtra("subtitles", subtitleUrl);
                }

                // Vimu ships under two package names depending on how it was
                // installed, and only one of them exists on any given device.
                for (String pkg : new String[]{ "net.gtvbox.videoplayer", "net.gtvbox.vimuhd" }) {
                    intent.setPackage(pkg);
                    try {
                        startActivityForResult(intent, REQUEST_PLAY_VIDEO);
                        return;
                    } catch (Exception ignored) {
                        // Not this package — try the next.
                    }
                }

                // Nothing to launch. Say so rather than failing silently, since
                // from the web side a missing app looks identical to a broken
                // stream.
                android.widget.Toast.makeText(MainActivity.this,
                        "Vimu Player is not installed", android.widget.Toast.LENGTH_LONG).show();
            });
        }

        /** Whether Vimu is installed, so the UI can offer it only when it exists. */
        @JavascriptInterface
        public boolean hasVimu() {
            for (String pkg : new String[]{ "net.gtvbox.videoplayer", "net.gtvbox.vimuhd" }) {
                try {
                    getPackageManager().getPackageInfo(pkg, 0);
                    return true;
                } catch (Exception ignored) { }
            }
            return false;
        }

        @JavascriptInterface
        public void playVideoMx(String url, String title, double startTimeSec,
                                 String subtitleUrls, String subtitleLabels) {
            mainHandler.post(() -> {
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(Uri.parse(url), "video/*");
                intent.putExtra("title",         title);
                intent.putExtra("position",      (int)(startTimeSec * 1000));
                intent.putExtra("return_result",  true);
                // decode_mode is deliberately NOT set.
                //
                // Passing (byte) 1 forced hardware decoding. When a track is not
                // hardware decodable on the device, MX cannot honour that and
                // says so in a dialog, which has to be dismissed before it
                // restarts the title on the software decoder. Playback worked,
                // so the only thing the override ever produced on a Fire TV
                // stick was an interruption.
                //
                // Omitting it leaves the choice to MX's own decoder preference,
                // which already falls back from hardware to software silently.

                try {
                    org.json.JSONArray urls   = new org.json.JSONArray(subtitleUrls != null ? subtitleUrls : "[]");
                    org.json.JSONArray labels = new org.json.JSONArray(subtitleLabels != null ? subtitleLabels : "[]");
                    if (urls.length() > 0) {
                        Uri[]    subUris  = new Uri[urls.length()];
                        String[] subNames = new String[urls.length()];
                        for (int i = 0; i < urls.length(); i++) {
                            subUris[i]  = Uri.parse(urls.getString(i));
                            subNames[i] = i < labels.length() ? labels.getString(i) : ("Subtitle " + (i + 1));
                        }
                        intent.putExtra("subs",      subUris);
                        intent.putExtra("subs.name", subNames);
                    }
                } catch (Exception ignored) {
                    // Malformed subtitle JSON — play without subs rather than failing the launch
                }

                for (String pkg : new String[]{ "com.mxtech.videoplayer.pro", "com.mxtech.videoplayer.ad" }) {
                    intent.setPackage(pkg);
                    try {
                        //noinspection deprecation
                        startActivityForResult(intent, REQUEST_PLAY_VIDEO);
                        return;
                    } catch (ActivityNotFoundException ignored) {}
                }

                // Neither MX Player variant installed — fall back to ExoPlayer
                Intent fallback = new Intent(MainActivity.this, PlayerActivity.class);
                fallback.putExtra("url",           url);
                fallback.putExtra("title",         title);
                fallback.putExtra("start_time_ms", (long)(startTimeSec * 1000));
                //noinspection deprecation
                startActivityForResult(fallback, REQUEST_PLAY_VIDEO);
            });
        }

        // ── Local ROM library (on-device) ──────────────────────────────────
        // Separate from the Media Server's network-hosted ROM support — this
        // reads ROMs stored directly on this device's own storage.

        /** Opens Android's folder picker (Storage Access Framework). Result
         *  (tree URI, persisted with read permission) comes back via
         *  window.__vaultTvRomFolderPicked(uriString) — empty string if cancelled. */
        @JavascriptInterface
        public void pickRomFolder() {
            mainHandler.post(() -> {
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                //noinspection deprecation
                startActivityForResult(intent, REQUEST_PICK_ROM_FOLDER);
            });
        }

        /** Returns the previously-picked ROM folder's tree URI, or "" if none set. */
        @JavascriptInterface
        public String getSavedRomFolderUri() {
            SharedPreferences prefs = getSharedPreferences("vaulttv_roms", MODE_PRIVATE);
            return prefs.getString("tree_uri", "");
        }

        /**
         * Recursively scans a previously-granted tree URI for ROM files, matching
         * the same extension set server/index.js's ROM_PLATFORMS uses. Runs on a
         * background thread (SAF traversal does I/O) and delivers the result via
         * window.__vaultTvRomFilesListed(jsonArrayString) on the main thread.
         */
        @JavascriptInterface
        public void listRomFiles(String treeUriString) {
            new Thread(() -> {
                List<String> games = new ArrayList<>();
                try {
                    Uri treeUri = Uri.parse(treeUriString);
                    DocumentFile root = DocumentFile.fromTreeUri(MainActivity.this, treeUri);
                    if (root != null) walkRomTree(root, games);
                } catch (Exception e) {
                    // Permission revoked, folder deleted, etc. — return whatever we found.
                }
                String json = "[" + String.join(",", games) + "]";
                mainHandler.post(() ->
                    webView.evaluateJavascript(
                        "window.__vaultTvRomFilesListed && window.__vaultTvRomFilesListed("
                            + JSONObject.quote(json) + ");",
                        null));
            }).start();
        }

        private void walkRomTree(DocumentFile dir, List<String> results) {
            for (DocumentFile child : dir.listFiles()) {
                if (child.isDirectory()) {
                    walkRomTree(child, results);
                } else if (child.getName() != null) {
                    String name = child.getName();
                    int dot = name.lastIndexOf('.');
                    if (dot < 0) continue;
                    String ext = name.substring(dot + 1).toLowerCase();
                    String platform = ROM_PLATFORMS.get(ext);
                    if (platform == null) continue;
                    String jsonObj = "{"
                        + "\"name\":" + JSONObject.quote(name.substring(0, dot))
                        + ",\"filename\":" + JSONObject.quote(name)
                        + ",\"uri\":" + JSONObject.quote(child.getUri().toString())
                        + ",\"ext\":" + JSONObject.quote(ext)
                        + ",\"platform\":" + JSONObject.quote(platform)
                        + "}";
                    results.add(jsonObj);
                }
            }
        }

        /**
         * Launches a ROM (by content:// URI) in RetroArch. Tries a direct
         * ACTION_VIEW at RetroArch first; if that fails to resolve (RetroArch's
         * exact intent-filter varies by version) falls back to just opening
         * RetroArch itself via its own launcher intent, same three-tier pattern
         * used for PXPlay. If RetroArch isn't installed at all, opens its
         * Play Store listing.
         */
        @JavascriptInterface
        public void launchRom(String uriString) {
            mainHandler.post(() -> {
                Uri romUri = Uri.parse(uriString);
                Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                viewIntent.setDataAndType(romUri, "application/octet-stream");
                viewIntent.setPackage("com.retroarch");
                viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    startActivity(viewIntent);
                    return;
                } catch (ActivityNotFoundException ignored) {}

                Intent launchIntent = getPackageManager().getLaunchIntentForPackage("com.retroarch");
                if (launchIntent != null) {
                    try {
                        startActivity(launchIntent);
                        return;
                    } catch (ActivityNotFoundException ignored) {}
                }

                try {
                    startActivity(new Intent(Intent.ACTION_VIEW,
                        Uri.parse("https://play.google.com/store/apps/details?id=com.retroarch")));
                } catch (ActivityNotFoundException ignored) {}
            });
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView     = findViewById(R.id.webView);
        progressBar = findViewById(R.id.progressBar);

        // Hardware acceleration for smooth video decode on FireTV Stick
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

        // Bridge so the web page can signal it consumed the back button
        webView.addJavascriptInterface(new VaultTVBridge(), "vaulttvBridge");

        // Cast: no-ops on FireTV (no Play services), so this is safe to call
        // unconditionally rather than gating on isRunningOnTelevision().
        castController = new CastController(this, webView);
        castController.init();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // "VaultTV-App" is always present — it marks this as OUR native Android WebView
        // (phone or TV), which the React auth code uses to route Google sign-in through
        // the vaulttv://auth/callback deep-link flow (this WebView's own interception of
        // accounts.google.com below + onNewIntent isn't TV-gated, so it works identically
        // on phones). "VaultTV-FireTV" is added ONLY on actual TV hardware — that one is
        // solely for choosing the D-pad/TV layout vs. the touch/mobile layout.
        // These must stay separate: they were the same flag until this fix, which broke
        // Google sign-in on phones (fell through to the plain-browser redirect flow,
        // stranding the user in the system browser with no way back into the app) the
        // moment phones stopped being misidentified as TVs.
        settings.setUserAgentString(settings.getUserAgentString() + " VaultTV-App");
        if (isRunningOnTelevision()) {
            settings.setUserAgentString(settings.getUserAgentString() + " VaultTV-FireTV");
        }

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                // Intercept the Supabase OAuth authorize URL and open it in Silk.
                // This must happen BEFORE Supabase can 302-redirect to accounts.google.com —
                // Android's shouldOverrideUrlLoading does NOT fire on server-side redirects,
                // so if we let the WebView load the Supabase URL, the WebView silently
                // follows the redirect to Google and Google blocks it as an embedded browser.
                // Opening the Supabase URL in Silk means the entire auth flow (Supabase →
                // Google → back to Supabase → vaulttv://callback) stays in Silk.
                if (url.contains("/auth/v1/authorize") || url.contains("accounts.google.com")) {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    startActivity(intent);
                    return true;
                }
                // intent:// links (e.g. LibraryPanel's "launch PXPlay if installed, else
                // Play Store" logic) work automatically in a normal Chrome tab — Chrome has
                // built-in intent:// resolution, including its S.browser_fallback_url
                // handling — but a plain WebView understands neither: it throws
                // net::ERR_UNKNOWN_URL_SCHEME, and Intent.parseUri() alone doesn't apply
                // the fallback either (that's Chrome-specific, not an OS/framework
                // behavior), so we have to replicate both parts here ourselves.
                if (url.startsWith("intent://")) {
                    try {
                        Intent intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                        boolean launched = false;
                        try {
                            startActivity(intent);
                            launched = true;
                        } catch (ActivityNotFoundException e) {
                            // The exact scheme/host encoded in the intent:// URL (fabricated
                            // client-side — we don't actually know the target app's real
                            // deep-link filters) may not match any activity the target app
                            // registers, even though the app itself is genuinely installed.
                            // Fall back to the package's own default launcher intent — this
                            // just opens the app normally, the same as tapping its icon,
                            // and only requires knowing the package name is correct.
                            String pkg = intent.getPackage();
                            if (pkg != null) {
                                Intent launchIntent = getPackageManager().getLaunchIntentForPackage(pkg);
                                if (launchIntent != null) {
                                    try {
                                        startActivity(launchIntent);
                                        launched = true;
                                    } catch (ActivityNotFoundException ignored) {}
                                }
                            }
                        }
                        if (!launched) {
                            String fallbackUrl = intent.getStringExtra("browser_fallback_url");
                            if (fallbackUrl != null) {
                                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(fallbackUrl)));
                            }
                        }
                    } catch (URISyntaxException e) {
                        // Malformed intent:// URI — nothing we can do.
                    }
                    return true;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
                webView.evaluateJavascript(SPATIAL_NAV_JS, null);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            private View customView;

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                customView = view;
                setContentView(view);
                getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_FULLSCREEN |
                    View.SYSTEM_UI_FLAG_HIDE_NAVIGATION |
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                );
            }

            @Override
            public void onHideCustomView() {
                setContentView(R.layout.activity_main);
                webView     = findViewById(R.id.webView);
                progressBar = findViewById(R.id.progressBar);
                progressBar.setVisibility(View.GONE);
                customView = null;
                webView.evaluateJavascript(SPATIAL_NAV_JS, null);
            }
        });

        webView.loadUrl(VAULTTV_URL);
    }

    // ── TV hardware detection ──────────────────────────────────────────────
    // UiModeManager is the standard Android API for this — it's how the OS itself
    // tells apps "you are running on a television," independent of screen size or
    // any string-based heuristic. FEATURE_LEANBACK is the equivalent PackageManager
    // signal Amazon/Google actually require TV apps to declare, so checking both
    // covers FireTV (uses UI_MODE_TYPE_TELEVISION) and any Android TV variant.
    private boolean isRunningOnTelevision() {
        UiModeManager uiModeManager = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
        boolean isTvUiMode = uiModeManager != null
            && uiModeManager.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;
        boolean hasLeanback = getPackageManager().hasSystemFeature("android.software.leanback");
        return isTvUiMode || hasLeanback;
    }

    // ── Deep-link callback from Silk after Google OAuth ───────────────────
    // When Silk finishes OAuth it redirects to vaulttv://auth/callback#tokens.
    // Android fires onNewIntent (not shouldOverrideUrlLoading) because the URL
    // comes from an external app (Silk), not from within the WebView.
    // singleTop launchMode ensures this activity is reused rather than recreated.
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        Uri data = intent.getData();
        if (data != null && "vaulttv".equals(data.getScheme())) {
            String fragment = data.getFragment();
            String query    = data.getQuery();
            String payload  = (fragment != null && !fragment.isEmpty()) ? fragment
                            : (query    != null && !query.isEmpty())    ? query
                            : "";
            if (!payload.isEmpty()) {
                String safe = payload.replace("\\", "\\\\").replace("'", "\\'");
                String js   = "window.__vaulttvAuthCallback && window.__vaulttvAuthCallback('" + safe + "');";
                webView.evaluateJavascript(js, null);
            }
            // Re-inject spatial nav after returning from OAuth (Silk clears focus state)
            webView.evaluateJavascript("window.__snav=false;", null);
            webView.evaluateJavascript(SPATIAL_NAV_JS, null);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            // Delegate back entirely to the web app's router.
            // The web app calls window.history.back() or vaulttvBridge.backHandled() as needed.
            // We never call webView.goBack() — the SPA manages its own history stack.
            webView.evaluateJavascript("window.__vaulttvBack && window.__vaulttvBack()", null);
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    // ── Native player finished — update JS watch history ────────────────────
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode == REQUEST_PICK_ROM_FOLDER) {
            String pickedUri = "";
            if (data != null && resultCode == RESULT_OK && data.getData() != null) {
                Uri treeUri = data.getData();
                // Persist read access across app restarts/reboots — without this the
                // permission is only valid for the current process lifetime.
                getContentResolver().takePersistableUriPermission(treeUri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getSharedPreferences("vaulttv_roms", MODE_PRIVATE)
                    .edit().putString("tree_uri", treeUri.toString()).apply();
                pickedUri = treeUri.toString();
            }
            String safe = pickedUri.replace("\\", "\\\\").replace("'", "\\'");
            webView.evaluateJavascript(
                "window.__vaultTvRomFolderPicked && window.__vaultTvRomFolderPicked('" + safe + "');",
                null);
            return;
        }

        if (requestCode != REQUEST_PLAY_VIDEO) return;

        if (data != null && resultCode == PlayerActivity.RESULT_RETRY_VLC) {
            // ExoPlayer couldn't handle the audio codec — silently relaunch with VLC
            String url        = data.getStringExtra("url");
            long   startMs    = data.getLongExtra("start_time_ms", 0);
            Intent vlcIntent  = new Intent(this, VlcPlayerActivity.class);
            vlcIntent.putExtra("url",           url);
            vlcIntent.putExtra("start_time_ms", startMs);
            //noinspection deprecation
            startActivityForResult(vlcIntent, REQUEST_PLAY_VIDEO);
            return; // another Activity is starting — don't restore focus yet
        }

        if (data != null && resultCode == RESULT_OK) {
            long posMs; long durMs; boolean autoAdv;
            if (data.hasExtra("end_by")) {
                // MX Player's own result contract (sites.google.com/site/mxvpen/api) —
                // different key names/types than our own PlayerActivity/VlcPlayerActivity,
                // since MX Player is a separate app we don't control the shape of.
                posMs   = data.getIntExtra("position", 0);
                durMs   = data.getIntExtra("duration", 0);
                autoAdv = "playback_completion".equals(data.getStringExtra("end_by"));
            } else {
                posMs   = data.getLongExtra("position_ms", 0);
                durMs   = data.getLongExtra("duration_ms", 0);
                autoAdv = data.getBooleanExtra("auto_advance", false);
            }
            String js = "window.__nativePlayerDone && window.__nativePlayerDone("
                      + posMs + "," + durMs + "," + autoAdv + ");";
            webView.evaluateJavascript(js, null);
        }

        // Always restore WebView focus — even when data is null (player killed by OS,
        // or Back pressed before the Activity fully initialised). Without this the
        // WebView stays unfocused and renders a blank screen on exit.
        webView.requestFocus();
        webView.invalidate();
        webView.evaluateJavascript("window.__playerReturn=Date.now();", null);
        mainHandler.postDelayed(() ->
            webView.evaluateJavascript(
                "(function(){" +
                "  var sel='button:not([disabled]),a[href],[data-card],[tabindex=\"0\"]';" +
                "  var el=Array.from(document.querySelectorAll(sel)).find(function(e){" +
                "    var r=e.getBoundingClientRect();" +
                "    return r.width>0&&r.height>0&&r.top>=0&&r.top<window.innerHeight;" +
                "  });" +
                "  if(el){el.focus();el.classList.add('snav-focused');}" +
                "})()", null),
        400);
    }

    @Override
    protected void onPause()  { super.onPause();  webView.onPause(); if (castController != null) castController.onPause(); }
    @Override
    protected void onResume() { super.onResume(); webView.onResume(); if (castController != null) castController.onResume(); }
    @Override
    protected void onDestroy(){ super.onDestroy(); webView.destroy(); }
}
