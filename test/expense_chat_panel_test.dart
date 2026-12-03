import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/app/app_routes.dart';
import 'package:rembo/app/rembo_app.dart';
import 'package:rembo/core/data/app_state.dart';
import 'package:rembo/core/data/chat_history.dart';
import 'package:rembo/core/data/local_backend.dart';
import 'package:rembo/core/data/local_store.dart';
import 'package:rembo/features/chat/expense_chat_screen.dart';
import 'package:rembo/features/expenses/capture_screen.dart';

class _ConnectedDemo extends DemoBackend {
  _ConnectedDemo() : super(latency: Duration.zero);

  @override
  bool get isDemo => false;

  @override
  Future<Map<String, dynamic>> expenseChat(Map<String, Object?> request) async {
    final message = request['message'] as String;
    return {
      'message': message,
      'reply': 'Brouillon conservé',
      'draft': <String, dynamic>{'supplier': 'Taxi', 'amountCents': 6000},
    };
  }
}

void main() {
  testWidgets(
    'launcher opens and closes on different routes and restores a thread',
    (tester) async {
      final state = AppState(
        _ConnectedDemo(),
        chat: ChatHistory(store: (_) async => MemoryStore()),
      );
      addTearDown(state.dispose);
      await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
      await tester.pumpWidget(
        RemboApp(state: state, initialRoute: AppRoutes.capture),
      );
      const launcher = ValueKey('rembo-chat-launcher');
      expect(find.byKey(launcher), findsOneWidget);

      await tester.tap(find.byKey(launcher));
      await tester.pumpAndSettle();
      expect(find.byType(ExpenseChatScreen), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Taxi 60 DH');
      await tester.tap(find.byTooltip('Envoyer'));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsOneWidget);

      await tester.tap(find.byTooltip('Nouvelle conversation'));
      await tester.pumpAndSettle();
      expect(find.text('Taxi 60 DH'), findsNothing);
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
    },
  );
}
