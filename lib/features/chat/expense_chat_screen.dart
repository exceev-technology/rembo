import 'dart:async';
import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/data/app_state.dart';
import '../../core/widgets/rembo_widgets.dart';
import '../expenses/expense_form_screen.dart';

class ExpenseChatScreen extends StatefulWidget {
  const ExpenseChatScreen({super.key});

  @override
  State<ExpenseChatScreen> createState() => _ExpenseChatScreenState();
}

class _ExpenseChatScreenState extends State<ExpenseChatScreen> {
  final _input = TextEditingController();
  final _scroll = ScrollController();
  final _turns = <Map<String, String>>[];
  final _voices = <int, String>{};
  static const _player = MethodChannel('rembo/chat_audio');
  bool _played = false;
  Map<String, dynamic>? _draft;
  bool _busy = false;
  String? _error;

  static const _audioTypes = {
    'ogg': 'audio/ogg',
    'opus': 'audio/ogg',
    'mp3': 'audio/mpeg',
    'wav': 'audio/wav',
    'webm': 'audio/webm',
    'm4a': 'audio/mp4',
    'mp4': 'audio/mp4',
    'flac': 'audio/flac',
  };

  @override
  void dispose() {
    if (_played) unawaited(_stopPlayback());
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _play(String voice) async {
    try {
      _played = true;
      await _player.invokeMethod<void>('play', base64Decode(voice));
    } catch (_) {
      if (mounted) {
        showRemboSnackBar(context, tr('Impossible de lire la réponse vocale.'));
      }
    }
  }

  Future<void> _stopPlayback() async {
    try {
      await _player.invokeMethod<void>('stop');
    } catch (_) {
      // Playback may have ended when the screen closed.
    }
  }

  Future<void> _send({bool audio = false}) async {
    final message = _input.text.trim();
    if (_busy || (!audio && message.isEmpty)) return;
    final state = AppScope.read(context);
    final userId = state.user?.id;
    final language = Localizations.localeOf(context).languageCode;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final request = <String, Object?>{
        'history': _turns.length > 12
            ? _turns.sublist(_turns.length - 12)
            : _turns,
        'draft': _draft,
        'language': language,
      };
      if (audio) {
        final file = await FilePicker.pickFile(
          type: FileType.custom,
          allowedExtensions: _audioTypes.keys.toList(),
        );
        if (file == null) return;
        final mime = _audioTypes[file.extension?.toLowerCase()];
        final length = await file.length();
        if (mime == null || length == null || length > 5 * 1024 * 1024) {
          throw const RemboException('Choisissez un audio de moins de 5 Mo.');
        }
        request['audio'] = base64Encode(await file.readAsBytes());
        request['mime'] = mime;
      } else {
        request['message'] = message;
      }
      final reply = await state.expenseChat(request);
      if (!mounted || state.user?.id != userId) return;
      String answer = reply['reply'] as String? ?? '';
      if (reply['lookup'] case final Map<String, dynamic> lookup) {
        await state.refresh();
        if (!mounted || state.user?.id != userId) return;
        answer = state.loadError == null
            ? _lookup(state, lookup)
            : tr('Impossible de charger les données de REMBO.');
      }
      setState(() {
        if (!audio && _input.text.trim() == message) _input.clear();
        _turns.add({
          'author': 'person',
          'body': reply['message'] as String? ?? message,
        });
        _turns.add({'author': 'rembo', 'body': answer});
        if (reply['voice'] case final String voice when voice.isNotEmpty) {
          _voices[_turns.length - 1] = voice;
        }
        _draft = reply['draft'] as Map<String, dynamic>?;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _scroll.hasClients) {
          _scroll.jumpTo(_scroll.position.maxScrollExtent);
        }
      });
    } on RemboException catch (error) {
      if (mounted) setState(() => _error = tr(error.message));
    } catch (_) {
      if (mounted) setState(() => _error = tr('Assistant indisponible'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String _lookup(AppState state, Map<String, dynamic> lookup) {
    final query = (lookup['query'] as String? ?? '').trim().toLowerCase();
    if (lookup['kind'] == 'policy') {
      final policy = state.companyPolicy;
      final rules = state.policies.where(
        (rule) => query.isEmpty || rule.category.toLowerCase().contains(query),
      );
      return [
        tr('Délai de déclaration : {days} jours', {
          'days': policy.deadlineDays,
        }),
        tr(
          policy.projectRequired
              ? 'Projet ou client obligatoire'
              : 'Projet ou client facultatif',
        ),
        for (final rule in rules)
          '${tr(rule.category)} · ${formatMad(rule.limitCents)} · '
              '${tr(rule.receiptRequired ? 'Justificatif requis' : 'Justificatif facultatif')}',
        if (query.isNotEmpty && rules.isEmpty)
          tr('Aucune règle trouvée pour cette catégorie.'),
      ].join('\n');
    }
    if (lookup['kind'] == 'status') {
      final own = [...state.mine]
        ..sort((a, b) => b.createdAt.compareTo(a.createdAt));
      final matches = own
          .where(
            (e) =>
                query.isEmpty ||
                e.title.toLowerCase().contains(query) ||
                e.category.toLowerCase().contains(query),
          )
          .take(5);
      return matches.isEmpty
          ? tr('Aucune dépense personnelle ne correspond.')
          : matches
                .map(
                  (e) =>
                      '${e.title} · ${formatDayShort(e.date ?? e.createdAt)} · '
                      '${formatMad(e.amountCents)} · ${e.status.label}',
                )
                .join('\n');
    }
    return tr('Assistant indisponible');
  }

  void _review(AppState state) {
    final data = _draft;
    final user = state.user;
    if (user == null || data == null || !state.canDeclare) return;
    ExpenseFormScreen.open(
      context,
      initialDraft: Expense(
        id: data['id'] as String? ?? '',
        employeeId: user.id,
        employeeName: user.fullName,
        supplier: data['supplier'] as String? ?? '',
        amountCents: (data['amountCents'] as num?)?.toInt() ?? 0,
        category: data['category'] as String? ?? '',
        project: data['project'] as String? ?? '',
        reason: data['reason'] as String? ?? '',
        createdAt: DateTime.now(),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('REMBO')),
      body: SafeArea(
        child: Column(
          children: [
            Expanded(
              child: ListView(
                controller: _scroll,
                padding: const EdgeInsets.all(16),
                children: [
                  if (_turns.isEmpty)
                    Text(
                      tr(
                        'Décrivez une dépense ou posez une question sur vos remboursements.',
                      ),
                    ),
                  for (final (index, turn) in _turns.indexed)
                    Align(
                      alignment: turn['author'] == 'person'
                          ? AlignmentDirectional.centerEnd
                          : AlignmentDirectional.centerStart,
                      child: Card(
                        child: Padding(
                          padding: const EdgeInsets.all(12),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(turn['body']!),
                              if (_voices[index] case final String voice)
                                TextButton.icon(
                                  onPressed: () => _play(voice),
                                  icon: const Icon(Icons.play_arrow_rounded),
                                  label: Text(tr('Écouter la réponse')),
                                ),
                            ],
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            if (_busy) const LinearProgressIndicator(),
            if (_draft != null && state.canDeclare)
              TextButton.icon(
                onPressed: _busy ? null : () => _review(state),
                icon: const Icon(Icons.edit_note),
                label: Text(tr('Vérifier la dépense')),
              ),
            Padding(
              padding: const EdgeInsets.all(12),
              child: Row(
                children: [
                  IconButton(
                    onPressed: _busy ? null : () => _send(audio: true),
                    tooltip: tr('Joindre un audio'),
                    icon: const Icon(Icons.attach_file),
                  ),
                  Expanded(
                    child: TextField(
                      controller: _input,
                      enabled: !_busy,
                      maxLines: 3,
                      minLines: 1,
                      decoration: InputDecoration(
                        hintText: tr('Votre message'),
                      ),
                    ),
                  ),
                  IconButton(
                    onPressed: _busy ? null : () => _send(),
                    tooltip: tr('Envoyer'),
                    icon: const Icon(Icons.send_outlined),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
