import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/core/data/chat_history.dart';
import 'package:rembo/core/data/local_store.dart';

void main() {
  test(
    'history restores separate threads and drafts for one account only',
    () async {
      final files = <String, LocalStore>{};
      Future<LocalStore> store(String account) async =>
          files.putIfAbsent(account, MemoryStore.new);

      final first = ChatHistory(store: store);
      await first.open('account-a', persist: true);
      final taxi = first.active!;
      first.append(
        taxi,
        message: 'Taxi',
        reply: 'Combien ?',
        draft: {'supplier': 'Taxi'},
      );
      for (var i = 0; i < 8; i++) {
        first.append(
          taxi,
          message: 'Contexte $i',
          reply: 'Réponse $i',
          draft: {'supplier': 'Taxi'},
        );
      }
      first.start();
      final meal = first.active!;
      first.append(
        meal,
        message: 'Repas',
        reply: 'Pour quel client ?',
        draft: {'supplier': 'Repas'},
      );
      first.select(taxi);
      // A new open waits for the writes already queued by the old account.
      await first.open('account-b', persist: true);
      expect(first.threads, isEmpty);
      first.dispose();

      final restored = ChatHistory(store: store);
      addTearDown(restored.dispose);
      await restored.open('account-a', persist: true);
      expect(restored.active?.id, taxi.id);
      expect(restored.active?.draft?['supplier'], 'Taxi');
      expect(restored.active?.turns, hasLength(18));
      expect(restored.active?.turns.first['body'], 'Taxi');
      expect(restored.active?.turns.last['body'], 'Réponse 7');
      restored.select(
        restored.threads.firstWhere((thread) => thread.id == meal.id),
      );
      expect(restored.active?.turns.first['body'], 'Repas');
      expect(restored.active?.draft?['supplier'], 'Repas');
    },
  );

  test(
    'deleting a thread survives reopening and ignores a late reply',
    () async {
      final file = MemoryStore();
      final history = ChatHistory(store: (_) async => file);
      addTearDown(history.dispose);
      await history.open('account', persist: true);
      final taxi = history.active!;
      history.append(taxi, message: 'Taxi', reply: 'Combien ?', draft: null);
      history.start();
      final meal = history.active!;
      history.append(
        meal,
        message: 'Repas',
        reply: 'Quel client ?',
        draft: null,
      );
      history.begin(meal);
      history.remove(meal);
      history.append(
        meal,
        message: 'Atlas',
        reply: 'Réponse tardive',
        draft: null,
      );
      history.end(meal);
      expect(history.active, same(taxi));
      expect(history.threads, [taxi]);

      await history.open('other-account', persist: false);
      await history.open('account', persist: true);
      expect(history.threads.map((thread) => thread.id), [taxi.id]);
      history.remove(history.active!);
      expect(history.active?.turns, isEmpty);
      expect(history.threads, isEmpty);
      await history.open('other-account', persist: false);
      await history.open('account', persist: true);
      expect(history.active?.turns, isEmpty);
      expect(history.threads, isEmpty);
    },
  );
}
