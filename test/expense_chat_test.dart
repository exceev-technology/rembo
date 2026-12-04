import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/core/data/app_state.dart';
import 'package:rembo/core/data/local_backend.dart';
import 'package:rembo/core/widgets/rembo_logo.dart';
import 'package:rembo/features/chat/expense_chat_screen.dart';
import 'package:rembo/features/expenses/expense_form_screen.dart';

class _ChatBackend extends DemoBackend {
  _ChatBackend() : super(latency: Duration.zero);

  Map<String, Object?>? lastRequest;

  @override
  Future<Map<String, dynamic>> expenseChat(Map<String, Object?> request) async {
    lastRequest = request;
    final message = request['message'];
    if (message == 'Quel est le délai ?') {
      return {
        'message': message,
        'draft': request['draft'],
        'lookup': <String, dynamic>{'kind': 'policy', 'query': ''},
      };
    }
    return {
      'message': message ?? 'Taxi pour Atlas, 60 DH',
      'reply':
          'Le taxi est prêt à être relu.\n\n'
          '• Fournisseur : **Taxi**\n• **Montant** : 60,00 MAD',
      'voice': 'UklGRg==',
      'draft': <String, dynamic>{
        'id': '5d8356bf-45d7-4de9-b4ab-2837baf61f01',
        'supplier': 'Taxi',
        'amountCents': 6000,
        'category': 'Transport',
        'project': 'Atlas',
      },
    };
  }
}

void main() {
  testWidgets('the microphone can discard or send a recorded message', (
    tester,
  ) async {
    final backend = _ChatBackend();
    final state = AppState(backend);
    addTearDown(state.dispose);
    final messenger = tester.binding.defaultBinaryMessenger;
    const channel = MethodChannel('com.llfbandit.record/messages');
    String? path;
    var allowed = false;
    messenger.setMockMethodCallHandler(channel, (call) async {
      switch (call.method) {
        case 'create':
          final id = (call.arguments as Map)['recorderId'];
          final events = MethodChannel('com.llfbandit.record/events/$id');
          messenger.setMockMethodCallHandler(events, (_) async => null);
          addTearDown(() => messenger.setMockMethodCallHandler(events, null));
        case 'hasPermission':
          return allowed;
        case 'start':
          path = (call.arguments as Map)['path'] as String;
          File(path!).writeAsBytesSync([1, 2, 3]);
        case 'stop':
          return path;
      }
      return null;
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
    await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(home: ExpenseChatScreen()),
      ),
    );
    await tester.pumpAndSettle();

    Future<void> tapAndWait(String tooltip, Finder result) async {
      for (
        var i = 0;
        i < 40 && find.byTooltip(tooltip).evaluate().isEmpty;
        i++
      ) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)),
        );
        await tester.pump();
      }
      await tester.tap(find.byTooltip(tooltip));
      for (var i = 0; i < 40 && result.evaluate().isEmpty; i++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)),
        );
        await tester.pump();
      }
      expect(result, findsOneWidget);
    }

    expect(find.byIcon(Icons.attach_file_rounded), findsNothing);
    await tapAndWait(
      'Enregistrer un vocal',
      find.text('Autorisez REMBO à utiliser le microphone.'),
    );
    expect(backend.lastRequest, isNull);
    allowed = true;
    await tapAndWait(
      'Enregistrer un vocal',
      find.byTooltip('Annuler le vocal'),
    );
    await tapAndWait(
      'Annuler le vocal',
      find.byTooltip('Enregistrer un vocal'),
    );
    expect(backend.lastRequest, isNull);
    expect(File(path!).existsSync(), isFalse);

    await tapAndWait(
      'Enregistrer un vocal',
      find.byTooltip('Envoyer le vocal'),
    );
    await tapAndWait('Envoyer le vocal', find.text('Écouter la réponse'));
    expect(backend.lastRequest, containsPair('audio', 'AQID'));
    expect(backend.lastRequest, containsPair('mime', 'audio/mp4'));
    expect(backend.lastRequest, isNot(contains('message')));
    expect(find.text('Taxi pour Atlas, 60 DH'), findsOneWidget);
    final sentRequest = backend.lastRequest;
    await tapAndWait(
      'Enregistrer un vocal',
      find.byTooltip('Annuler le vocal'),
    );
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(home: ExpenseChatScreen(active: false)),
      ),
    );
    for (
      var i = 0;
      i < 40 && find.byTooltip('Annuler le vocal').evaluate().isNotEmpty;
      i++
    ) {
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 20)),
      );
      await tester.pump();
    }
    expect(find.byTooltip('Annuler le vocal'), findsNothing);
    expect(File(path!).existsSync(), isFalse);
    expect(backend.lastRequest, same(sentRequest));
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
  });

  testWidgets(
    'chat keeps the proposal during a policy question and opens review',
    (tester) async {
      final backend = _ChatBackend();
      final state = AppState(backend);
      addTearDown(state.dispose);
      await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
      final before = state.mine.length;
      await state.chat.open(state.chatAccount!, persist: false);
      for (var i = 0; i < 8; i++) {
        state.chat.append(
          state.chat.active!,
          message: i == 0 ? 'Ce taxi est pour Atlas' : 'Message de contexte $i',
          reply: 'Contexte conservé',
          draft: null,
        );
      }

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: const MaterialApp(home: ExpenseChatScreen()),
        ),
      );
      await tester.pumpAndSettle();

      Future<void> send(String message) async {
        await tester.enterText(find.byType(TextField), message);
        await tester.pump();
        await tester.tap(find.byTooltip('Envoyer'));
        await tester.pumpAndSettle();
      }

      await send('Taxi pour Atlas, 60 DH');
      expect(find.text('Le taxi est prêt à être relu.'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('chat-reply-list-row')),
        findsNWidgets(2),
      );
      expect(
        find.text('Montant : 60,00 MAD', findRichText: true),
        findsOneWidget,
      );
      final sentHistory = backend.lastRequest?['history'] as List;
      expect(sentHistory, hasLength(8));
      expect(sentHistory.first['body'], 'Message de contexte 4');
      expect(sentHistory.last['body'], 'Contexte conservé');
      expect(sentHistory.toString(), isNot(contains('Ce taxi est pour Atlas')));
      final fullHistory = state.chat.active!.turns;
      expect(fullHistory, hasLength(18));
      expect(fullHistory.first['body'], 'Ce taxi est pour Atlas');
      final brand = find.byKey(const ValueKey('chat-brand-mark'));
      expect(tester.widget<RemboLogo>(brand).showWordmark, isFalse);
      expect(find.text('REMBO'), findsNothing);
      expect(
        find.byTooltip('Historique des conversations').hitTestable(),
        findsOneWidget,
      );
      expect(
        find.byTooltip('Nouvelle conversation').hitTestable(),
        findsOneWidget,
      );
      expect(find.text('Écouter la réponse'), findsOneWidget);
      const channel = MethodChannel('rembo/chat_audio');
      final calls = <MethodCall>[];
      final messenger = tester.binding.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(
        channel,
        (call) async => calls.add(call),
      );
      addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
      await tester.tap(find.text('Écouter la réponse'));
      await tester.pumpAndSettle();
      expect(calls.single.method, 'play');
      expect(state.mine, hasLength(before));

      await send('Quel est le délai ?');
      expect(
        find.textContaining('Délai de déclaration : 60 jours'),
        findsOneWidget,
      );
      expect(backend.lastRequest?['history'], isNotEmpty);
      await tester.scrollUntilVisible(
        find.text('Ce taxi est pour Atlas'),
        300,
        scrollable: find.descendant(
          of: find.byType(ListView),
          matching: find.byType(Scrollable),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Ce taxi est pour Atlas'), findsOneWidget);

      await tester.tap(find.text('Vérifier la dépense'));
      await tester.pumpAndSettle();
      final form = tester.widget<ExpenseFormScreen>(
        find.byType(ExpenseFormScreen),
      );
      expect(form.initialDraft?.supplier, 'Taxi');
      expect(form.initialDraft?.amountCents, 6000);
      expect(form.initialDraft?.project, 'Atlas');
      expect(state.mine, hasLength(before));
    },
  );
}
