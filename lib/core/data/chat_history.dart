import 'dart:convert';

import 'package:flutter/foundation.dart';

import 'ids.dart';
import 'local_store.dart';
import 'local_store_none.dart' if (dart.library.io) 'local_store_io.dart';

typedef ChatStore = Future<LocalStore?> Function(String account);

Future<LocalStore?> _deviceChatStore(String account) => openDeviceStore(
  namespace: 'rembo-chat-${base64Url.encode(utf8.encode(account))}',
  requireEncryption: true,
);

/// Text and draft are saved together. Audio is replayable in this session
/// without writing the recording or generated voice to the history file.
class ChatThread {
  ChatThread({String? id, List<Map<String, String>>? turns, this.draft})
    : id = id ?? newUuid(),
      turns = turns ?? [];

  final String id;
  final List<Map<String, String>> turns;
  final voices = <int, String>{};
  Map<String, dynamic>? draft;
  bool busy = false;

  String? get title {
    for (final turn in turns) {
      if (turn['author'] == 'person') return turn['body'];
    }
    return null;
  }

  Map<String, Object?> toJson() => {'id': id, 'turns': turns, 'draft': draft};

  static ChatThread fromJson(Map<String, dynamic> data) => ChatThread(
    id: data['id'] as String,
    turns: (data['turns'] as List<dynamic>)
        .map(
          (dynamic value) =>
              Map<String, String>.from(value as Map<String, dynamic>),
        )
        .toList(),
    draft: data['draft'] as Map<String, dynamic>?,
  );
}

class ChatHistory extends ChangeNotifier {
  ChatHistory({ChatStore store = _deviceChatStore}) : _openStore = store;

  final ChatStore _openStore;
  final _threads = <ChatThread>[];
  ChatThread? active;
  String? _account;
  LocalStore? _store;
  Future<void>? _load;
  Future<void> _writes = Future.value();
  int _generation = 0;
  bool _disposed = false;
  bool ready = false;
  bool storageFailed = false;

  List<ChatThread> get threads => List.unmodifiable(_threads);
  bool belongsTo(String? account) => account != null && _account == account;

  Future<void> open(String account, {required bool persist}) {
    if (_account == account) return _load ?? Future.value();
    reset();
    _account = account;
    final generation = _generation;
    return _load = _restore(account, persist, generation);
  }

  Future<void> _restore(String account, bool persist, int generation) async {
    LocalStore? store;
    List<ChatThread> restored = [];
    String? selected;
    var failed = false;
    if (persist) {
      try {
        await _writes;
        store = await _openStore(account);
        final raw = await store?.read();
        if (raw != null) {
          final data = jsonDecode(raw) as Map<String, dynamic>;
          selected = data['active'] as String?;
          restored = (data['threads'] as List<dynamic>)
              .map(
                (dynamic t) => ChatThread.fromJson(t as Map<String, dynamic>),
              )
              .toList();
        }
      } catch (_) {
        failed = true;
        store = null;
      }
    }
    if (_disposed || _generation != generation) return;
    _store = store;
    _threads.addAll(restored);
    active =
        _threads.where((thread) => thread.id == selected).firstOrNull ??
        _threads.firstOrNull ??
        ChatThread();
    ready = true;
    storageFailed = failed;
    notifyListeners();
  }

  void start() {
    if (!ready || active?.turns.isEmpty == true) return;
    final thread = ChatThread();
    active = thread;
    _threads.insert(0, thread);
    _save();
  }

  void select(ChatThread thread) {
    if (!_threads.contains(thread)) return;
    active = thread;
    _save();
  }

  void remove(ChatThread thread) {
    if (!ready || !_threads.remove(thread)) return;
    if (identical(active, thread)) {
      active = _threads.firstOrNull ?? ChatThread();
    }
    thread.voices.clear();
    _save();
  }

  void begin(ChatThread thread) {
    thread.busy = true;
    notifyListeners();
  }

  void end(ChatThread thread) {
    thread.busy = false;
    if (!_disposed) notifyListeners();
  }

  void append(
    ChatThread thread, {
    required String message,
    required String reply,
    required Map<String, dynamic>? draft,
    String? voice,
  }) {
    if (_disposed ||
        (!identical(active, thread) && !_threads.contains(thread))) {
      return;
    }
    thread.turns.addAll([
      {'author': 'person', 'body': message},
      {'author': 'rembo', 'body': reply},
    ]);
    thread.draft = draft;
    if (voice != null && voice.isNotEmpty) {
      thread.voices[thread.turns.length - 1] = voice;
    }
    _threads.remove(thread);
    _threads.insert(0, thread);
    _save();
  }

  void _save() {
    final store = _store;
    if (store != null) {
      final generation = _generation;
      final snapshot = jsonEncode({
        'active': active?.id,
        'threads': _threads.map((thread) => thread.toJson()).toList(),
      });
      _writes = _writes.then((_) async {
        try {
          await store.write(snapshot);
        } catch (_) {
          if (!_disposed && generation == _generation) {
            storageFailed = true;
            notifyListeners();
          }
        }
      });
    }
    notifyListeners();
  }

  void reset() {
    _generation++;
    _account = null;
    _store = null;
    _load = null;
    _threads.clear();
    active = null;
    ready = false;
    storageFailed = false;
  }

  @override
  void dispose() {
    _disposed = true;
    reset();
    super.dispose();
  }
}
