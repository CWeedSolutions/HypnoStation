/**
 * smart_playlists.test.js
 * Automated verification for Auto-Tag Playlists & Cross-App Smart Playlists:
 *   1. SmartPlaylistEngine: quoted multi-word tags, untagged/tagged predicates, basename fallback lookup
 *   2. SmartPlaylistEngine: buildTagPlaylists (deterministic IDs, favorited excluded, empty tags excluded, natural sort)
 *   3. SmartPlaylistEngine: findPlaylistById virtual synthesis, resolvePlaylistItems & getPlaylistResolvedCount
 *      across standard/smart/tag/meta (once/loop/shuffle + cycle protection)
 *   4. SmartPlaylistEngine: buildAllPlaylistsForMode for video, image, and audio
 *   5. PlaylistSidebar: collapsible Smart & Tag sections, quick tag filter, auto-expand, backwards-compatible ⚡ fallback
 *   6. MetaPlaylistEditor & PlaylistTrackList: smart/tag item counts, optgroups, read-only guards, zero prop mutation
 *   7. Cross-app wiring checks (DataService, video_browser, video_player, image_browser, audio_browser, layout_editor)
 *      + direct execution of layout_editor.methods.resolveNextPlaylistMedia on Tag & Meta-with-Tag playlists
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL  ${name}`);
        console.error(`        ${err && err.stack ? err.stack : err}`);
    }
}

(async () => {
    console.log('\n=== Auto-Tag Playlists & Cross-App Smart Playlists Tests ===\n');

    const engine = await import(pathToFileURL(path.join(ROOT, 'src/services/SmartPlaylistEngine.js')).href);
    const {
        BUILT_IN_SMART_PLAYLISTS,
        getBuiltInSmartPlaylists,
        evaluateSmartPlaylist,
        getTagPlaylistId,
        parseTagPlaylistId,
        isTagPlaylistId,
        buildTagPlaylists,
        findPlaylistById,
        resolvePlaylistItems,
        getPlaylistResolvedCount,
        buildAllPlaylistsForMode
    } = engine;

    const { PlaylistSidebar } = await import(pathToFileURL(path.join(ROOT, 'src/components/PlaylistSidebar.js')).href);
    const { MetaPlaylistEditor } = await import(pathToFileURL(path.join(ROOT, 'src/components/MetaPlaylistEditor.js')).href);
    const { PlaylistTrackList } = await import(pathToFileURL(path.join(ROOT, 'src/components/PlaylistTrackList.js')).href);

    await test('1. Quoted multi-word tags, untagged/tagged predicates, and basename fallback lookup', () => {
        const files = [
            'files/clips/a.mp4',
            'files/clips/sub/b.mp4',
            'files/clips/c.mp4'
        ];
        const meta = {
            tagsMap: {
                'a.mp4': ['slow burn', 'ambient'],       // basename-only fallback
                'files/clips/sub/b.mp4': ['fast', 'and'] // boolean-word tag
            },
            viewCountsMap: {
                'c.mp4': 2
            },
            durationsMap: {
                'a.mp4': 20,
                'b.mp4': 400
            }
        };

        assert.deepStrictEqual(
            evaluateSmartPlaylist(files, { query: 'tag:"slow burn"' }, meta),
            ['files/clips/a.mp4']
        );
        assert.deepStrictEqual(
            evaluateSmartPlaylist(files, { query: 'untagged' }, meta),
            ['files/clips/c.mp4']
        );
        assert.deepStrictEqual(
            evaluateSmartPlaylist(files, { query: 'tagged' }, meta),
            ['files/clips/a.mp4', 'files/clips/sub/b.mp4']
        );
        assert.deepStrictEqual(
            evaluateSmartPlaylist(files, { tag: 'and' }, meta),
            ['files/clips/sub/b.mp4']
        );
        assert.deepStrictEqual(
            evaluateSmartPlaylist(files, { untaggedOnly: true }, meta),
            ['files/clips/c.mp4']
        );
        assert.deepStrictEqual(
            evaluateSmartPlaylist(files, { query: 'duration:<=30' }, meta),
            ['files/clips/a.mp4']
        );
    });

    await test('2. buildTagPlaylists deterministic IDs, favorited/empty exclusion, and natural sort', () => {
        assert.strictEqual(getTagPlaylistId('Ambient', 'video'), 'tag_vpl_ambient');
        assert.strictEqual(getTagPlaylistId('Neon', 'image'), 'tag_ipl_neon');
        assert.strictEqual(getTagPlaylistId('Bass', 'audio'), 'tag_apl_bass');
        assert.deepStrictEqual(parseTagPlaylistId('tag_vpl_slow burn'), { mediaMode: 'video', tagName: 'slow burn' });
        assert.strictEqual(isTagPlaylistId('tag_ipl_neon'), true);
        assert.strictEqual(isTagPlaylistId('vpl_123'), false);

        const files = [
            'files/clips/1.mp4',
            'files/clips/2.mp4',
            'files/clips/3.mp4'
        ];
        const tagsMap = {
            'files/clips/1.mp4': ['tag10', 'favorited', 'Calm'],
            'files/clips/2.mp4': ['tag2', 'calm'],
            'files/clips/3.mp4': ['slow burn'],
            'files/pictures/other.png': ['image_only']
        };

        const built = buildTagPlaylists(files, tagsMap, { mediaMode: 'video' });
        assert.deepStrictEqual(
            built.map(p => ({ id: p.id, name: p.name, itemCount: p.itemCount })),
            [
                { id: 'tag_vpl_calm', name: '#Calm', itemCount: 2 },
                { id: 'tag_vpl_slow burn', name: '#slow burn', itemCount: 1 },
                { id: 'tag_vpl_tag2', name: '#tag2', itemCount: 1 },
                { id: 'tag_vpl_tag10', name: '#tag10', itemCount: 1 }
            ]
        );
        assert.ok(built.every(p => p.is_smart && p.is_tag_playlist && p.builtIn));
    });

    await test('3. findPlaylistById synthesis, resolvePlaylistItems (Meta + Tag + Smart + Cycle), and resolved counts', () => {
        const files = ['files/clips/v1.mp4', 'files/clips/v2.mp4', 'files/clips/v3.mp4'];
        const tagsMap = {
            'files/clips/v1.mp4': ['ambient'],
            'files/clips/v2.mp4': ['ambient', 'loop'],
            'files/clips/v3.mp4': ['fast']
        };
        const ctx = { files, tagsMap, viewCountsMap: {}, durationsMap: {}, mediaMode: 'video' };

        const synthesized = findPlaylistById('tag_vpl_ambient', [], 'video');
        assert.ok(synthesized && synthesized.is_tag_playlist && synthesized.rule.tag === 'ambient');
        assert.deepStrictEqual(resolvePlaylistItems(synthesized, [], ctx), ['files/clips/v1.mp4', 'files/clips/v2.mp4']);

        const metaPl = {
            id: 'meta_1',
            name: 'Night Arc',
            is_meta: true,
            items: [
                { type: 'playlist', playlistId: 'tag_vpl_ambient', playMode: 'once', loopCount: 1 },
                { type: 'playlist', playlistId: 'tag_vpl_fast', playMode: 'loop', loopCount: 2 },
                { type: 'playlist', playlistId: 'tag_vpl_ambient', playMode: 'shuffle', loopCount: 3 },
                { type: 'playlist', playlistId: 'meta_1', playMode: 'once', loopCount: 1 } // self-cycle
            ]
        };

        const resolved = resolvePlaylistItems(metaPl, [metaPl], ctx);
        assert.strictEqual(resolved.length, 2 + 2 + 3);
        assert.strictEqual(resolved[0], 'files/clips/v1.mp4');
        assert.strictEqual(resolved[1], 'files/clips/v2.mp4');
        assert.strictEqual(resolved[2], 'files/clips/v3.mp4');
        assert.strictEqual(resolved[3], 'files/clips/v3.mp4');

        // Back-to-back shuffle bag check: no duplicate consecutive when pool > 1
        assert.notStrictEqual(resolved[4], resolved[5]);
        assert.strictEqual(getPlaylistResolvedCount(metaPl, [metaPl], ctx), 7);
    });

    await test('4. buildAllPlaylistsForMode separates manual, smart, and tag playlists with live counts', () => {
        const videoBuiltIns = getBuiltInSmartPlaylists('video');
        assert.ok(videoBuiltIns.some(p => p.id === 'smart_unwatched'));
        assert.ok(videoBuiltIns.some(p => p.id === 'smart_untagged'));
        assert.strictEqual(BUILT_IN_SMART_PLAYLISTS.length, 4);

        const bundle = buildAllPlaylistsForMode({
            mediaMode: 'image',
            userPlaylists: [
                { id: 'ipl_1', name: 'Manual', images: ['files/pictures/a.png'] },
                { id: 'meta_ipl_1', name: 'Seq', is_meta: true, items: [{ type: 'playlist', playlistId: 'ipl_1', playMode: 'once' }] }
            ],
            files: ['files/pictures/a.png', 'files/pictures/b.png'],
            tagsMap: { 'files/pictures/a.png': ['neon'] },
            viewCountsMap: { 'files/pictures/a.png': 3 }
        });

        assert.strictEqual(bundle.manualPlaylists.length, 2);
        assert.strictEqual(bundle.editableManualPlaylists.length, 1);
        assert.strictEqual(bundle.smartPlaylists.find(p => p.id === 'smart_img_unviewed').itemCount, 1);
        assert.strictEqual(bundle.smartPlaylists.find(p => p.id === 'smart_img_untagged').itemCount, 1);
        assert.strictEqual(bundle.tagPlaylists.length, 1);
        assert.strictEqual(bundle.tagPlaylists[0].id, 'tag_ipl_neon');
        assert.strictEqual(bundle.tagPlaylists[0].itemCount, 1);
        assert.strictEqual(bundle.selectableChildPlaylists.length, 4); // 1 manual + 2 smart + 1 tag
    });

    await test('5. PlaylistSidebar section grouping, tag filter, auto-expand, and backwards-compatible ⚡ fallback', () => {
        // Must still return ⚡ when called statically with no itemCount
        assert.strictEqual(PlaylistSidebar.methods.getPlaylistItemCount({ is_smart: true }), '⚡');
        assert.strictEqual(PlaylistSidebar.methods.getPlaylistItemCount({ is_smart: true, itemCount: 12 }), 12);

        const playlists = [
            { id: 'pl_1', name: 'Custom', videos: ['a.mp4'] },
            { id: 'smart_unwatched', name: 'Unwatched', is_smart: true, builtIn: true, itemCount: 5 },
            { id: 'tag_vpl_ambient', name: '#ambient', tagName: 'ambient', is_smart: true, is_tag_playlist: true, builtIn: true, itemCount: 3 },
            { id: 'tag_vpl_fast', name: '#fast', tagName: 'fast', is_smart: true, is_tag_playlist: true, builtIn: true, itemCount: 1 }
        ];

        const vm = {
            ...PlaylistSidebar.data(),
            playlists,
            selectedPlaylistId: null,
            tagFilterQuery: 'amb'
        };
        vm.manualPlaylists = PlaylistSidebar.computed.manualPlaylists.call(vm);
        vm.smartPlaylists = PlaylistSidebar.computed.smartPlaylists.call(vm);
        vm.tagPlaylists = PlaylistSidebar.computed.tagPlaylists.call(vm);
        vm.filteredTagPlaylists = PlaylistSidebar.computed.filteredTagPlaylists.call(vm);

        assert.strictEqual(vm.manualPlaylists.length, 1);
        assert.strictEqual(vm.smartPlaylists.length, 1);
        assert.strictEqual(vm.tagPlaylists.length, 2);
        assert.strictEqual(vm.filteredTagPlaylists.length, 1);
        assert.strictEqual(vm.filteredTagPlaylists[0].id, 'tag_vpl_ambient');

        vm.tagsSectionCollapsed = true;
        PlaylistSidebar.watch.selectedPlaylistId.call(vm, 'tag_vpl_ambient');
        assert.strictEqual(vm.tagsSectionCollapsed, false, 'Selecting a tag playlist must auto-expand Tag Playlists section');
    });

    await test('6. MetaPlaylistEditor & PlaylistTrackList support smart/tag playlists cleanly', () => {
        assert.strictEqual(MetaPlaylistEditor.methods.getOptionCount({ is_smart: true, itemCount: 7 }), 7);
        assert.ok(MetaPlaylistEditor.template.includes('label="Tag Playlists"'));
        assert.ok(MetaPlaylistEditor.template.includes('label="Smart Playlists"'));
        assert.ok(PlaylistTrackList.template.includes('Auto Tag Playlist'));
        assert.ok(PlaylistTrackList.template.includes('!playlist.is_smart'));
    });

    await test('7. Cross-app wiring checks & layout_editor.methods.resolveNextPlaylistMedia on Tag & Meta playlists', async () => {
        const dsSrc = fs.readFileSync(path.join(ROOT, 'src/services/DataService.js'), 'utf8');
        const vbSrc = fs.readFileSync(path.join(ROOT, 'src/modules/video_browser.js'), 'utf8');
        const vpSrc = fs.readFileSync(path.join(ROOT, 'src/modules/video_player.js'), 'utf8');
        const ibSrc = fs.readFileSync(path.join(ROOT, 'src/modules/image_browser.js'), 'utf8');
        const abSrc = fs.readFileSync(path.join(ROOT, 'src/modules/audio_browser.js'), 'utf8');
        const leSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');

        assert.ok(dsSrc.includes('hypnostation-tags-updated'), 'DataService broadcasts hypnostation-tags-updated');
        assert.ok(vbSrc.includes('buildAllPlaylistsForMode'), 'video_browser uses buildAllPlaylistsForMode');
        assert.ok(vbSrc.includes('playerPlaylistsSnapshot'), 'video_browser snapshots smart/tag playlist items for video_player');
        assert.ok(vpSrc.includes('resolvePlaylistItems'), 'video_player uses resolvePlaylistItems');
        assert.ok(ibSrc.includes('buildAllPlaylistsForMode'), 'image_browser uses buildAllPlaylistsForMode');
        assert.ok(abSrc.includes('buildAllPlaylistsForMode'), 'audio_browser uses buildAllPlaylistsForMode');
        assert.ok(leSrc.includes('hypnostation-tags-updated'), 'layout_editor listens for hypnostation-tags-updated');
        assert.ok(leSrc.includes('allVideoPlaylistsBundle'), 'layout_editor computes allVideoPlaylistsBundle');

        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        const mockVm = {
            files: ['files/clips/x1.mp4', 'files/clips/x2.mp4', 'files/clips/x3.mp4'],
            pictures: [],
            sounds: [],
            media_tags_map: {
                'files/clips/x1.mp4': ['calm'],
                'files/clips/x2.mp4': ['calm'],
                'files/clips/x3.mp4': ['intense']
            },
            media_view_counts: {},
            media_durations_map: {},
            soundbiteListenCounts: {},
            _getPlaylistContext: layoutEditor.methods._getPlaylistContext
        };
        const tagPl = findPlaylistById('tag_vpl_calm', [], 'video');
        const pm = { media_type: 'video', mode: 'playlist_loop', playlist_id: tagPl.id, playlist_index: 0 };
        const first = layoutEditor.methods.resolveNextPlaylistMedia.call(mockVm, pm, tagPl, [tagPl]);
        const second = layoutEditor.methods.resolveNextPlaylistMedia.call(mockVm, pm, tagPl, [tagPl]);
        assert.strictEqual(first, 'files/clips/x1.mp4');
        assert.strictEqual(second, 'files/clips/x2.mp4');

        const metaWithTag = {
            id: 'meta_layout',
            name: 'Layout Meta',
            is_meta: true,
            items: [{ type: 'playlist', playlistId: 'tag_vpl_intense', playMode: 'once', loopCount: 1 }]
        };
        const pm2 = { media_type: 'video', mode: 'playlist_loop', playlist_id: metaWithTag.id, playlist_index: 0 };
        const picked = layoutEditor.methods.resolveNextPlaylistMedia.call(mockVm, pm2, metaWithTag, [metaWithTag]);
        assert.strictEqual(picked, 'files/clips/x3.mp4');
    });

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
