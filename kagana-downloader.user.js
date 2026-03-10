// ==UserScript==
// @name         Kagane.org Manga Long Strip Downloader
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Download manga chapters as one long JPG strip from Kagane.org
// @author       You
// @match        https://kagane.org/*
// @grant        GM_download
// @grant        GM_addStyle
// ==/UserScript==

(function() {
    'use strict';

    // ============================================
    // CONFIGURATION
    // ============================================
    const CONFIG = {
        targetWidth: 800,             // Width of final JPG in pixels
        jpgQuality: 0.92,             // JPG compression quality (0-1)
        scrollDelay: 800,             // ms between scrolls (medium speed)
        maxIdleScrolls: 8,            // Stop if no new images after this many scrolls
        maxCanvasDimension: 32767,    // Browser-safe upper bound for width/height
        maxCanvasArea: 268000000,     // Browser-safe upper bound for total pixels
        defaultExportMode: 'full-quality', // 'one-strip' or 'full-quality'
        buttonPosition: 'bottom-right' // Button placement
    };

    let downloadButton = null;
    let progressDisplay = null;
    let modeSelector = null;
    let discoveredImageMap = new Map();
    let discoveryCounter = 0;
    let activeScrollContainer = null;
    let exportMode = CONFIG.defaultExportMode;

    // ============================================
    // UTILITY FUNCTIONS
    // ============================================

    function getImageSource(img) {
        return (
            img.currentSrc ||
            img.src ||
            img.getAttribute('data-src') ||
            img.getAttribute('data-lazy-src') ||
            img.getAttribute('data-original') ||
            img.getAttribute('data-url') ||
            ''
        ).trim();
    }

    function normalizeUrl(rawUrl) {
        if (!rawUrl) return '';
        try {
            const parsed = new URL(rawUrl, location.href);
            parsed.hash = '';
            return parsed.toString();
        } catch {
            return rawUrl;
        }
    }

    function getExplicitPageNumber(img) {
        const numericAttrs = [
            img.getAttribute('data-page'),
            img.getAttribute('data-index'),
            img.getAttribute('data-num'),
            img.closest('[data-page]')?.getAttribute('data-page'),
            img.closest('[data-index]')?.getAttribute('data-index')
        ];

        for (const value of numericAttrs) {
            const num = Number(value);
            if (Number.isFinite(num) && num > 0) return num;
        }

        const textAttrs = [img.getAttribute('alt'), img.getAttribute('title')].filter(Boolean);
        for (const text of textAttrs) {
            // Only accept explicit page labels to avoid matching chapter numbers.
            const match = String(text).match(/(?:page|pg|p)\s*#?\s*(\d{1,4})/i);
            if (match) return Number(match[1]);
        }

        return null;
    }

    function parsePageNumber(img, fallbackIndex) {
        const explicit = getExplicitPageNumber(img);
        if (explicit !== null) return explicit;

        return fallbackIndex + 1;
    }

    function hasPageHints(img) {
        const ownHints = [
            img.getAttribute('data-page'),
            img.getAttribute('data-index'),
            img.getAttribute('data-num'),
            img.getAttribute('data-src'),
            img.getAttribute('data-lazy-src')
        ];
        if (ownHints.some(Boolean)) return true;

        const context = `${img.className || ''} ${img.id || ''} ${img.closest('[class], [id]')?.className || ''}`.toLowerCase();
        const likelyHints = ['manga', 'chapter', 'reader', 'page', 'comic', 'entry-content'];
        return likelyHints.some((hint) => context.includes(hint));
    }

    function isPlaceholderSource(src) {
        if (!src) return true;
        const lower = src.toLowerCase();
        return (
            lower.includes('spacer.gif') ||
            lower.includes('blank.gif') ||
            lower.includes('pixel.gif') ||
            lower.startsWith('data:image/gif;base64,r0lgodh')
        );
    }

    function isLikelyMangaImage(img) {
        const src = getImageSource(img).toLowerCase();
        if (!src) return false;

        const classAndId = `${img.className || ''} ${img.id || ''}`.toLowerCase();
        const skipHints = ['avatar', 'icon', 'logo', 'banner', 'ad', 'emoji'];
        if (skipHints.some((hint) => classAndId.includes(hint))) return false;

        if (src.startsWith('data:image/svg')) return false;

        // Allow lazy-loaded pages even before layout dimensions are available.
        if (hasPageHints(img) && !isPlaceholderSource(src)) return true;

        const rect = img.getBoundingClientRect();
        const visualWidth = Math.max(rect.width, img.clientWidth, img.naturalWidth || 0);
        const visualHeight = Math.max(rect.height, img.clientHeight, img.naturalHeight || 0);

        // Manga pages are usually tall and reasonably large compared with UI assets.
        if (visualWidth < 120 || visualHeight < 120) return false;

        return true;
    }

    function countPendingLazyImages() {
        const allImages = Array.from(document.querySelectorAll('img'));
        let pending = 0;

        allImages.forEach((img) => {
            if (!(img instanceof HTMLImageElement)) return;

            const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
            if (!lazySrc) return;

            const normalizedLazy = normalizeUrl(lazySrc);
            const normalizedCurrent = normalizeUrl(img.currentSrc || img.src || '');
            if (normalizedLazy && normalizedLazy !== normalizedCurrent) {
                pending += 1;
            }
        });

        return pending;
    }

    function getBestImageUrl(img) {
        const candidates = [
            img.currentSrc,
            img.src,
            img.getAttribute('data-src'),
            img.getAttribute('data-lazy-src'),
            img.getAttribute('data-original'),
            img.getAttribute('data-url')
        ]
            .map((v) => (v || '').trim())
            .filter(Boolean)
            .map((v) => normalizeUrl(v));

        return candidates.find((u) => u && !isPlaceholderSource(u)) || candidates[0] || '';
    }

    function getElementImageCount(el) {
        try {
            return el.querySelectorAll('img').length;
        } catch {
            return 0;
        }
    }

    function findScrollableContainer() {
        const preferredSelectors = [
            '[class*="reader"]',
            '[id*="reader"]',
            '[class*="manga"]',
            '[class*="chapter"]',
            'main',
            'article'
        ];

        const candidates = [];
        preferredSelectors.forEach((selector) => {
            document.querySelectorAll(selector).forEach((el) => {
                if (el instanceof HTMLElement) candidates.push(el);
            });
        });

        document.querySelectorAll('div, section').forEach((el) => {
            if (el instanceof HTMLElement && getElementImageCount(el) >= 8) {
                candidates.push(el);
            }
        });

        let best = null;
        let bestScore = -1;

        for (const el of candidates) {
            const style = getComputedStyle(el);
            const overflowY = style.overflowY;
            const isScrollable = (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
                el.scrollHeight > el.clientHeight + 50;
            if (!isScrollable) continue;

            const imgCount = getElementImageCount(el);
            const travel = el.scrollHeight - el.clientHeight;
            const score = imgCount * 1000 + travel;
            if (score > bestScore) {
                best = el;
                bestScore = score;
            }
        }

        return best;
    }

    function getScrollState() {
        const container = activeScrollContainer || findScrollableContainer();
        if (container) {
            activeScrollContainer = container;
            return {
                isWindow: false,
                top: container.scrollTop,
                height: container.clientHeight,
                fullHeight: container.scrollHeight,
                container
            };
        }

        return {
            isWindow: true,
            top: window.scrollY,
            height: window.innerHeight,
            fullHeight: document.documentElement.scrollHeight || document.body.scrollHeight,
            container: null
        };
    }

    function scrollForward() {
        const state = getScrollState();
        const amount = Math.max(220, Math.round(state.height * 0.9));

        if (state.isWindow) {
            window.scrollBy({ top: amount, behavior: 'smooth' });
        } else {
            state.container.scrollBy({ top: amount, behavior: 'smooth' });
        }
    }

    function bounceBack() {
        const state = getScrollState();
        const amount = Math.max(120, Math.round(state.height * 0.35));

        if (state.isWindow) {
            window.scrollBy({ top: -amount, behavior: 'auto' });
        } else {
            state.container.scrollBy({ top: -amount, behavior: 'auto' });
        }
    }

    function isAtBottom() {
        const state = getScrollState();
        return state.top + state.height >= state.fullHeight - 8;
    }

    function resetDiscoveredImages() {
        discoveredImageMap = new Map();
        discoveryCounter = 0;
        activeScrollContainer = null;
    }

    function rememberDiscoveredImages() {
        const snapshot = collectImagesInOrder();

        snapshot.forEach((item) => {
            const key = item.discoveryKey;
            if (!key || !item.src || isPlaceholderSource(item.src)) return;

            if (!discoveredImageMap.has(key)) {
                discoveredImageMap.set(key, {
                    src: item.src,
                    pageNumber: item.pageNumber,
                    firstSeen: discoveryCounter++
                });
                return;
            }

            const existing = discoveredImageMap.get(key);
            if (isPlaceholderSource(existing.src) && !isPlaceholderSource(item.src)) {
                existing.src = item.src;
            }
            if (item.pageNumber < existing.pageNumber) {
                existing.pageNumber = item.pageNumber;
            }
        });

        return getDiscoveredImages();
    }

    function getDiscoveredImages() {
        const list = Array.from(discoveredImageMap.values());
        list.sort((a, b) => {
            if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
            return a.firstSeen - b.firstSeen;
        });
        return list;
    }

    function hydrateLazyImages() {
        const allImages = Array.from(document.querySelectorAll('img'));
        let promoted = 0;

        allImages.forEach((img) => {
            if (!(img instanceof HTMLImageElement)) return;

            const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
            const best = normalizeUrl(lazySrc || '');
            if (!best || isPlaceholderSource(best)) return;

            const current = normalizeUrl(img.currentSrc || img.src || '');
            if (!current || isPlaceholderSource(current)) {
                img.src = best;
                promoted += 1;
                return;
            }

            if (current !== best && !img.complete) {
                img.src = best;
                promoted += 1;
            }
        });

        return promoted;
    }

    /**
     * Extracts chapter name from page title and sanitizes it for filename
     * Example: "Under the Oak Tree - Chapter 1 - S1 Episode 1"
     * becomes: "Under_the_Oak_Tree_Chapter_1_S1_Episode_1.jpg"
     */
    function generateFilename() {
        const title = (document.title || 'kagane_chapter').trim();
        const normalized = title
            .replace(/[<>:"/\\|?*]/g, '_')
            .replace(/[^a-zA-Z0-9 _.-]/g, '')
            .replace(/[\s-]+/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '');

        return `${normalized || 'kagane_chapter'}.jpg`;
    }

    /**
     * Creates and injects the floating download button
     * Position: bottom-right with fixed positioning
     * Style: Visible, contrasting colors, rounded corners
     * Text: "Download Long Strip"
     */
    function createDownloadButton() {
        if (downloadButton) return;

        const btn = document.createElement('button');
        btn.className = 'manga-downloader-btn';
        btn.textContent = 'Download Long Strip';

        if (CONFIG.buttonPosition === 'bottom-left') {
            btn.style.right = 'auto';
            btn.style.left = '20px';
        }

        btn.addEventListener('click', () => {
            downloadLongStrip();
        });

        document.body.appendChild(btn);
        downloadButton = btn;
    }

    /**
     * Creates progress display element
     * Shows: "Loading: 45%" during scroll phase
     * Shows: "Stitching..." during canvas phase
     * Shows: "Complete!" when done
     */
    function createProgressDisplay() {
        if (progressDisplay) return;

        const el = document.createElement('div');
        el.className = 'manga-downloader-progress';
        el.style.display = 'none';
        el.textContent = 'Preparing...';

        if (CONFIG.buttonPosition === 'bottom-left') {
            el.style.right = 'auto';
            el.style.left = '20px';
        }

        document.body.appendChild(el);
        progressDisplay = el;
    }

    /**
     * Creates export mode selector UI
     * Modes:
     * - one-strip: always one file, may downscale to fit canvas limits
     * - full-quality: keep full width and split into parts when needed
     */
    function createModeSelector() {
        if (modeSelector) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'manga-downloader-mode';

        const label = document.createElement('label');
        label.className = 'manga-downloader-mode-label';
        label.textContent = 'Export mode';
        label.setAttribute('for', 'manga-downloader-mode-select');

        const select = document.createElement('select');
        select.className = 'manga-downloader-mode-select';
        select.id = 'manga-downloader-mode-select';

        const optOne = document.createElement('option');
        optOne.value = 'one-strip';
        optOne.textContent = 'One Long Strip';

        const optFull = document.createElement('option');
        optFull.value = 'full-quality';
        optFull.textContent = 'Full Quality (Multi-part)';

        select.appendChild(optOne);
        select.appendChild(optFull);
        select.value = exportMode;

        select.addEventListener('change', () => {
            exportMode = select.value === 'one-strip' ? 'one-strip' : 'full-quality';
        });

        wrapper.appendChild(label);
        wrapper.appendChild(select);

        if (CONFIG.buttonPosition === 'bottom-left') {
            wrapper.style.right = 'auto';
            wrapper.style.left = '20px';
        }

        document.body.appendChild(wrapper);
        modeSelector = wrapper;
    }

    /**
     * Updates progress display with percentage
     * @param {number|null} percent - Current percentage (0-100)
     * @param {string} status - Current status message
     */
    function updateProgress(percent, status) {
        if (!progressDisplay) return;

        if (!status) {
            progressDisplay.style.display = 'none';
            return;
        }

        const hasNumber = typeof percent === 'number' && Number.isFinite(percent);
        const clamped = hasNumber ? Math.min(100, Math.max(0, Math.round(percent))) : null;
        progressDisplay.textContent = hasNumber ? `${status}: ${clamped}%` : status;
        progressDisplay.style.display = 'block';
    }

    // ============================================
    // CORE FUNCTIONALITY
    // ============================================

    /**
     * Main download function - orchestrates the entire process
     */
    async function downloadLongStrip() {
        if (!downloadButton) return;

        try {
            resetDiscoveredImages();
            downloadButton.disabled = true;
            updateProgress(0, 'Starting');

            await scrollToLoadAllImages();
            await stitchAndDownload();

            updateProgress(null, 'Complete!');
            setTimeout(() => updateProgress(null, ''), 1800);
        } catch (error) {
            console.error('Download failed:', error);
            updateProgress(null, 'Failed - check console');
            alert(`Download failed: ${error?.message || 'Unknown error'}`);
        } finally {
            downloadButton.disabled = false;
        }
    }

    /**
     * Auto-scrolls the page to trigger loading of all images
     */
    async function scrollToLoadAllImages() {
        let previousImageCount = 0;
        let idleScrolls = 0;
        let previousPendingLazy = Number.POSITIVE_INFINITY;
        const totalImages = estimateTotalImages();

        updateProgress(0, 'Loading pages');

        return new Promise((resolve) => {
            const scrollInterval = setInterval(() => {
                hydrateLazyImages();
                const discovered = rememberDiscoveredImages();
                const currentImageCount = discovered.length;
                const pendingLazy = countPendingLazyImages();

                let percent = null;
                if (totalImages && totalImages > 0) {
                    percent = Math.min(100, (currentImageCount / totalImages) * 100);
                } else {
                    // Without a known total, use idle progress signal with a soft cap.
                    percent = Math.min(95, (idleScrolls / Math.max(1, CONFIG.maxIdleScrolls)) * 100);
                }
                updateProgress(percent, `Loading pages (${currentImageCount}${pendingLazy ? `, lazy ${pendingLazy}` : ''})`);

                scrollForward();

                if (currentImageCount > previousImageCount || pendingLazy < previousPendingLazy) {
                    idleScrolls = 0;
                    previousImageCount = currentImageCount;
                    previousPendingLazy = pendingLazy;
                } else {
                    idleScrolls += 1;
                }

                const reachedBottom = isAtBottom();
                if (reachedBottom) {
                    // Tiny bounce helps trigger IntersectionObserver-based lazy loaders.
                    bounceBack();
                }

                if (idleScrolls >= CONFIG.maxIdleScrolls && reachedBottom && pendingLazy === 0) {
                    clearInterval(scrollInterval);
                    updateProgress(100, 'Loading pages');
                    resolve();
                }
            }, CONFIG.scrollDelay);
        });
    }

    /**
     * Estimates total images (optional, for better progress)
     */
    function estimateTotalImages() {
        const pageAttrElements = document.querySelectorAll('[data-page], [data-index], [data-num]');
        let maxFromData = 0;

        pageAttrElements.forEach((el) => {
            const values = [
                el.getAttribute('data-page'),
                el.getAttribute('data-index'),
                el.getAttribute('data-num')
            ];
            values.forEach((value) => {
                const num = Number(value);
                if (Number.isFinite(num) && num > maxFromData) {
                    maxFromData = num;
                }
            });
        });

        if (maxFromData > 0) return maxFromData;

        const imageCount = collectImagesInOrder().length;
        return imageCount > 0 ? imageCount : null;
    }

    /**
     * Collects all unique image elements in page order
     */
    function collectImagesInOrder() {
        const allImages = Array.from(document.querySelectorAll('img'));
        const seen = new Set();
        const candidates = [];

        allImages.forEach((img, index) => {
            if (!(img instanceof HTMLImageElement)) return;
            if (!isLikelyMangaImage(img)) return;

            const src = getBestImageUrl(img);
            if (!src) return;

            const pageNumber = parsePageNumber(img, index);
            const explicitPageNumber = getExplicitPageNumber(img);
            const discoveryKey = explicitPageNumber !== null
                ? `page:${explicitPageNumber}`
                : `src:${src}`;
            const dedupeKey = isPlaceholderSource(src)
                ? `placeholder:${img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || pageNumber || index}`
                : discoveryKey;
            if (seen.has(dedupeKey)) return;
            seen.add(dedupeKey);

            candidates.push({ img, src, pageNumber, explicitPageNumber, discoveryKey, domIndex: index });
        });

        candidates.sort((a, b) => {
            if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
            return a.domIndex - b.domIndex;
        });

        return candidates;
    }

    /**
     * Loads an image from blob URL and returns a loaded HTMLImageElement
     * @param {string} src - The blob URL or image src
     */
    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.referrerPolicy = 'no-referrer';

            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error(`Failed to load image: ${src}`));

            img.src = src;
        });
    }

    function triggerDownload(blob, filename) {
        const objectUrl = URL.createObjectURL(blob);

        if (typeof GM_download === 'function') {
            GM_download({
                url: objectUrl,
                name: filename,
                saveAs: true,
                onload: () => URL.revokeObjectURL(objectUrl),
                onerror: () => URL.revokeObjectURL(objectUrl)
            });
            return;
        }

        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 2000);
    }

    function wait(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function stripJpgExtension(filename) {
        return filename.replace(/\.jpe?g$/i, '');
    }

    function getSafeMaxHeightForWidth(width) {
        const maxHeightByArea = Math.floor(CONFIG.maxCanvasArea / Math.max(1, width));
        return Math.max(1, Math.min(CONFIG.maxCanvasDimension, maxHeightByArea));
    }

    function buildScaledLayout(loadedImages, width) {
        let y = 0;
        return loadedImages.map((img) => {
            const scale = width / img.width;
            const scaledHeight = img.height * scale;
            const row = {
                element: img.element,
                sourceWidth: img.width,
                sourceHeight: img.height,
                scale,
                yStart: y,
                yEnd: y + scaledHeight,
                scaledHeight
            };
            y += scaledHeight;
            return row;
        });
    }

    async function exportSingleJpg(loadedImages, width, filename) {
        const layout = buildScaledLayout(loadedImages, width);
        const totalHeight = layout.length ? layout[layout.length - 1].yEnd : 0;

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = Math.max(1, Math.round(totalHeight));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Unable to get canvas context.');

        for (const row of layout) {
            ctx.drawImage(row.element, 0, row.yStart, width, row.scaledHeight);
        }

        const blob = await exportCanvasToJpeg(canvas).catch(() => {
            throw new Error('Canvas export failed. Chapter is too long for a single in-browser JPG at this size.');
        });

        triggerDownload(blob, filename);
    }

    async function exportStripInParts(loadedImages, width, baseFilename) {
        const layout = buildScaledLayout(loadedImages, width);
        const totalHeight = layout.length ? layout[layout.length - 1].yEnd : 0;
        const maxPartHeight = getSafeMaxHeightForWidth(width);
        const partCount = Math.max(1, Math.ceil(totalHeight / maxPartHeight));
        const nameBase = stripJpgExtension(baseFilename);

        for (let part = 0; part < partCount; part++) {
            const partStart = part * maxPartHeight;
            const partEnd = Math.min(totalHeight, partStart + maxPartHeight);
            const partHeight = Math.max(1, Math.round(partEnd - partStart));

            updateProgress(null, `Creating JPG part ${part + 1}/${partCount}...`);

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = partHeight;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('Unable to get canvas context.');

            for (const row of layout) {
                if (row.yEnd <= partStart || row.yStart >= partEnd) continue;

                const visibleStart = Math.max(row.yStart, partStart);
                const visibleEnd = Math.min(row.yEnd, partEnd);
                const visibleHeight = visibleEnd - visibleStart;
                if (visibleHeight <= 0) continue;

                const srcY = (visibleStart - row.yStart) / row.scale;
                const srcHeight = visibleHeight / row.scale;
                const destY = visibleStart - partStart;

                ctx.drawImage(
                    row.element,
                    0,
                    srcY,
                    row.sourceWidth,
                    srcHeight,
                    0,
                    destY,
                    width,
                    visibleHeight
                );
            }

            const blob = await exportCanvasToJpeg(canvas).catch(() => {
                throw new Error(`Canvas export failed on part ${part + 1}/${partCount}.`);
            });

            const partName = `${nameBase}_part_${String(part + 1).padStart(2, '0')}.jpg`;
            triggerDownload(blob, partName);
            await wait(120);
        }
    }

    function computeExportGeometry(loadedImages) {
        const totalHeightAtTarget = loadedImages.reduce((sum, img) => {
            const scale = CONFIG.targetWidth / img.width;
            return sum + (img.height * scale);
        }, 0);

        const safeMaxHeight = getSafeMaxHeightForWidth(CONFIG.targetWidth);
        const needsScaleDown = totalHeightAtTarget > safeMaxHeight;
        const downscale = needsScaleDown ? (safeMaxHeight / totalHeightAtTarget) : 1;

        const exportWidth = Math.max(1, Math.round(CONFIG.targetWidth * downscale));
        const exportHeight = Math.max(1, Math.round(totalHeightAtTarget * downscale));

        return {
            totalHeightAtTarget,
            exportWidth,
            exportHeight,
            downscale
        };
    }

    function exportCanvasToJpeg(canvas) {
        const qualityAttempts = [CONFIG.jpgQuality, 0.7, 0.55];

        return qualityAttempts.reduce((chain, quality) => {
            return chain.catch(() => {
                return new Promise((resolve, reject) => {
                    try {
                        canvas.toBlob((result) => {
                            if (result) {
                                resolve(result);
                                return;
                            }
                            reject(new Error(`Canvas export failed at quality ${quality}`));
                        }, 'image/jpeg', quality);
                    } catch (err) {
                        reject(err instanceof Error ? err : new Error(String(err)));
                    }
                });
            });
        }, Promise.reject(new Error('Init export attempts')));
    }

    /**
     * Main stitching function
     */
    async function stitchAndDownload() {
        updateProgress(null, 'Collecting images...');

        hydrateLazyImages();
        rememberDiscoveredImages();

        // Step 1: Get images in order
        const images = getDiscoveredImages();
        if (images.length === 0) {
            throw new Error('No manga images found on this page.');
        }

        updateProgress(0, 'Loading images');

        // Step 2: Load all images to get dimensions
        const loadedImages = [];
        for (let i = 0; i < images.length; i++) {
            const source = images[i];
            try {
                const loaded = await loadImage(source.src);
                loadedImages.push({ element: loaded, width: loaded.width, height: loaded.height });
            } catch (err) {
                console.warn(`Skipping image ${i + 1}/${images.length}:`, err);
            }

            const progress = ((i + 1) / images.length) * 100;
            updateProgress(progress, `Loading images (${i + 1}/${images.length})`);
        }

        if (loadedImages.length === 0) {
            throw new Error('All image loads failed.');
        }

        if (loadedImages.length < images.length) {
            console.warn(`Loaded ${loadedImages.length} of ${images.length} discovered images.`);
        }

        updateProgress(null, 'Stitching...');

        // Step 3: Decide whether to export as one strip or split into parts.
        const geometry = computeExportGeometry(loadedImages);
        const filename = generateFilename();

        const shouldSplitForQuality = exportMode === 'full-quality';

        if (geometry.downscale < 1 && shouldSplitForQuality) {
            const partCount = Math.ceil(geometry.totalHeightAtTarget / getSafeMaxHeightForWidth(CONFIG.targetWidth));
            console.warn(`Export exceeds single-canvas limits. Splitting into ${partCount} parts at full width.`);
            await exportStripInParts(loadedImages, CONFIG.targetWidth, filename);
            return;
        }

        if (geometry.downscale < 1) {
            const percent = Math.round(geometry.downscale * 100);
            console.warn(`Auto-downscaling export to ${percent}% to fit browser canvas limits.`);
            updateProgress(null, `Optimizing export size (${percent}%)...`);
            await exportSingleJpg(loadedImages, geometry.exportWidth, filename);
            return;
        }

        updateProgress(null, 'Creating JPG...');
        await exportSingleJpg(loadedImages, CONFIG.targetWidth, filename);
    }

    // ============================================
    // STYLES
    // ============================================

    /**
     * Adds custom CSS to the page
     */
    function addStyles() {
        GM_addStyle(`
            .manga-downloader-btn {
                position: fixed;
                bottom: 20px;
                right: 20px;
                z-index: 99999;
                background: linear-gradient(135deg, #ff6b6b, #ff3d68);
                color: #fff;
                border: none;
                border-radius: 10px;
                padding: 12px 20px;
                font-size: 15px;
                font-weight: 700;
                letter-spacing: 0.2px;
                cursor: pointer;
                box-shadow: 0 8px 20px rgba(0, 0, 0, 0.2);
                transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
            }
            .manga-downloader-btn:hover {
                transform: translateY(-1px) scale(1.02);
                box-shadow: 0 10px 24px rgba(0, 0, 0, 0.24);
            }
            .manga-downloader-btn:disabled {
                opacity: 0.55;
                cursor: not-allowed;
                transform: none;
                box-shadow: 0 6px 14px rgba(0, 0, 0, 0.16);
            }
            .manga-downloader-progress {
                position: fixed;
                bottom: 78px;
                right: 20px;
                z-index: 99999;
                background: rgba(24, 28, 34, 0.95);
                color: #fff;
                border-radius: 8px;
                padding: 9px 14px;
                font-size: 13px;
                font-weight: 600;
                box-shadow: 0 6px 14px rgba(0, 0, 0, 0.2);
                max-width: min(70vw, 320px);
                line-height: 1.3;
                backdrop-filter: blur(3px);
            }
            .manga-downloader-mode {
                position: fixed;
                bottom: 128px;
                right: 20px;
                z-index: 99999;
                background: rgba(24, 28, 34, 0.95);
                color: #fff;
                border-radius: 8px;
                padding: 8px 10px;
                box-shadow: 0 6px 14px rgba(0, 0, 0, 0.2);
                display: flex;
                flex-direction: column;
                gap: 6px;
                min-width: 220px;
            }
            .manga-downloader-mode-label {
                font-size: 12px;
                font-weight: 700;
                letter-spacing: 0.2px;
                opacity: 0.92;
            }
            .manga-downloader-mode-select {
                appearance: none;
                border: 1px solid rgba(255, 255, 255, 0.18);
                background: rgba(255, 255, 255, 0.08);
                color: #fff;
                border-radius: 6px;
                padding: 8px;
                font-size: 12px;
                font-weight: 600;
                outline: none;
            }
            .manga-downloader-mode-select:focus {
                border-color: rgba(255, 255, 255, 0.42);
            }
        `);
    }

    // ============================================
    // INITIALIZATION
    // ============================================

    /**
     * Sets up the script when page loads
     */
    function init() {
        addStyles();
        createDownloadButton();
        createProgressDisplay();
        createModeSelector();
    }

    // Wait for page to be fully loaded
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
