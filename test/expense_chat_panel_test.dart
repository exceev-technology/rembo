import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/app/app_routes.dart';
import 'package:rembo/app/rembo_app.dart';
import 'package:rembo/core/data/app_state.dart';
import 'package:rembo/core/data/chat_history.dart';
import 'package:rembo/core/data/local_backend.dart';
import 'package:rembo/core/data/local_store.dart';
import 'package:rembo/core/data/models.dart';
import 'package:rembo/features/chat/expense_chat_screen.dart';
import 'package:rembo/features/expenses/capture_screen.dart';

class _ConnectedDemo extends DemoBackend {
  _ConnectedDemo() : super(latency: Duration.zero);
  Map<String, Object?>? lastRequest;
  String? savedProposal;

  @override
  bool get isDemo => false;

  @override
  Future<Expense> saveDraft(
    Expense draft, {
    Uint8List? receiptBytes,
    String? receiptName,
    String? createId,
  }) {
    savedProposal = createId;
    return super.saveDraft(
      draft,
      receiptBytes: receiptBytes,
      receiptName: receiptName,
      createId: createId,
    );
  }

  @override
  Future<Map<String, dynamic>> expenseChat(Map<String, Object?> request) async {
    lastRequest = request;
    final message = request['message'] as String;
    if (message == 'Quel est le délai de déclaration ?') {
      return {
        'message': message,
        'lookup': <String, dynamic>{'kind': 'policy', 'query': ''},
        'draft': request['draft'],
      };
    }
    return {
      'message': message,
      'reply': 'Brouillon conservé',
      'draft': <String, dynamic>{
        'id': '5d8356bf-45d7-4de9-b4ab-2837baf61f01',
        'supplier': 'Taxi',
        'amountCents': message.contains('75') ? 7500 : 6000,
        'category': 'Transport',
        'reason': 'Course en taxi',
      },
    };
  }
}

void main() {
  testWidgets(
    'launcher opens and closes on different routes and restores a thread',
    (tester) async {
      final backend = _ConnectedDemo();
      final state = AppState(
        backend,
        chat: ChatHistory(store: (_) async => MemoryStore()),
      );
      addTearDown(state.dispose);
      await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
      final original = state.mine.map((expense) => expense.id).toSet();
      await tester.pumpWidget(
        RemboApp(state: state, initialRoute: AppRoutes.capture),
      );
      const launcher = ValueKey('rembo-chat-launcher');
      expect(find.byKey(launcher), findsOneWidget);

      await tester.tap(find.byKey(launcher));
      await tester.pumpAndSettle();
      expect(find.byType(ExpenseChatScreen), findsOneWidget);
      const illustration = ValueKey('rembo-chat-welcome-art');
      expect(find.byKey(illustration), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Taxi 60 DH');
      await tester.tap(find.byTooltip('Envoyer'));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsOneWidget);

      await tester.tap(find.byTooltip('Nouvelle conversation'));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsNothing);
      expect(find.byKey(illustration), findsOneWidget);
      await tester.tap(find.widgetWithText(ActionChip, 'Délai de déclaration'));
      await tester.pumpAndSettle();
      expect(
        find.textContaining('Délai de déclaration : 60 jours'),
        findsOneWidget,
      );
      expect(backend.lastRequest?['draft'], isNull);
      await tester.tap(find.byTooltip('Historique des conversations'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Taxi 60 DH'));
      await tester.pumpAndSettle();
      expect(find.text('Vérifier la dépense'), findsOneWidget);

      await tester.tap(find.byTooltip('Fermer le chat'));
      await tester.pumpAndSettle();
      expect(find.byType(CaptureScreen), findsOneWidget);
      expect(find.byType(ExpenseChatScreen), findsNothing);

      Navigator.of(tester.element(find.byType(CaptureScreen)))
          .pushNamed(AppRoutes.settings);
      await tester.pumpAndSettle();
      expect(find.byKey(launcher), findsOneWidget);
      await tester.tap(find.byKey(launcher));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'En fait 75 DH');
      await tester.tap(find.byTooltip('Envoyer'));
      await tester.pumpAndSettle();
      expect(
        backend.lastRequest?['history'].toString(),
        contains('Taxi 60 DH'),
      );
      expect(backend.lastRequest?['draft'], containsPair('amountCents', 6000));
      await tester.tap(find.text('Vérifier la dépense'));
      await tester.pumpAndSettle();
      final save = find.byKey(const ValueKey('form-save-draft'));
      await tester.ensureVisible(save);
      await tester.tap(save);
      await tester.pumpAndSettle();
      final saved = state.mine.singleWhere(
        (expense) => !original.contains(expense.id),
      );
      expect(backend.savedProposal, '5d8356bf-45d7-4de9-b4ab-2837baf61f01');
      expect(saved.amountCents, 7500);
      expect(saved.status.name, 'draft');

      await tester.tap(find.byKey(launcher));
      await tester.pumpAndSettle();

      Future<void> tapDeleteFor(String label) async {
        await tester.tap(find.byTooltip('Historique des conversations'));
        await tester.pumpAndSettle();
        final row = find.ancestor(
          of: find.text(label),
          matching: find.byWidgetPredicate((widget) => widget is PopupMenuItem),
        );
        await tester.tap(
          find.descendant(
            of: row,
            matching: find.byTooltip('Supprimer la conversation'),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('Supprimer cette conversation ?'), findsOneWidget);
      }

      await tapDeleteFor('Taxi 60 DH');
      await tester.tap(find.text('Annuler'));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsOneWidget);

      await tapDeleteFor('Taxi 60 DH');
      await tester.tap(find.text('Supprimer'));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsNothing);
      expect(
        find.textContaining('Délai de déclaration : 60 jours'),
        findsOneWidget,
      );
      expect(state.mine.any((expense) => expense.id == saved.id), isTrue);

      await tapDeleteFor('Quel est le délai de déclaration ?');
      await tester.tap(find.text('Supprimer'));
      await tester.pumpAndSettle();
      expect(find.byKey(illustration), findsOneWidget);
      expect(state.chat.threads, isEmpty);
    },
  );
}
