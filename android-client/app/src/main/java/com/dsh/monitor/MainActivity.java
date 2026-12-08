package com.dsh.monitor;

import android.annotation.SuppressLint;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.appcompat.app.AppCompatActivity;
import androidx.webkit.WebViewAssetLoader;

import com.dsh.monitor.bridge.DshJsBridge;
import com.dsh.monitor.data.DataRepository;

/**
 * Android Host Activity serving modular HTML/CSS/JS frontend via WebViewAssetLoader
 * and bridging native Keystore/SQLite/WSS/PluginHost services via DshJsBridge.
 */
public class MainActivity extends AppCompatActivity {
    private WebView webView;
    private DshJsBridge jsBridge;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.mainWebView);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);

        DataRepository repository = new DataRepository(this);
        jsBridge = new DshJsBridge(webView, repository);
        webView.addJavascriptInterface(jsBridge, "DshAndroid");

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String host = request != null && request.getUrl() != null ? request.getUrl().getHost() : null;
                String scheme = request != null && request.getUrl() != null ? request.getUrl().getScheme() : null;
                return !("https".equals(scheme) && "appassets.androidplatform.net".equals(host));
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }
        });

        webView.loadUrl("https://appassets.androidplatform.net/assets/web/index.html");
    }

    @Override
    protected void onDestroy() {
        if (jsBridge != null) {
            jsBridge.shutdown();
            jsBridge = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.removeJavascriptInterface("DshAndroid");
            webView.setWebViewClient(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
