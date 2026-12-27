import Capacitor
import Foundation
import LocalAuthentication
import Security

/// Secret de 32 octets par wallet, gardé dans le trousseau de l'iPhone et lisible seulement après Face ID / Touch ID.
///
/// Le secret ne suffit pas à lui seul : il déchiffre le mot de passe du wallet, gardé chiffré par le code web
/// (src/wallet/biometric.ts). Le système, et non l'app, exige la biométrie à la lecture (`biometryCurrentSet`) :
/// - pas de repli sur le code de l'iPhone ;
/// - secret perdu si un visage ou une empreinte est ajouté ou retiré ;
/// - secret jamais synchronisé ni copié dans une sauvegarde (`ThisDeviceOnly`).
/// Rien ici n'est journalisé.
@objc(KCBiometricPlugin)
class KCBiometricPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "KCBiometricPlugin"
    let jsName = "KCBiometric"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(#selector(status(_:))),
        CAPPluginMethod(#selector(create(_:))),
        CAPPluginMethod(#selector(read(_:))),
        CAPPluginMethod(#selector(discard(_:)))
    ]

    private static let service = "io.github.exocet1979.kcovenants.biometric.v1"
    // La lecture attend la réponse de l'utilisateur : hors de la file du pont, qui resterait bloquée.
    private let queue = DispatchQueue(label: "kcovenants.biometric", qos: .userInitiated)

    /// Biométrie utilisable maintenant ? Sinon, la raison.
    @objc func status(_ call: CAPPluginCall) {
        var error: NSError?
        if LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) {
            call.resolve(["available": true])
            return
        }
        let reason: String
        switch error.map({ LAError.Code(rawValue: $0.code) }) {
        case .some(.some(.biometryNotEnrolled)), .some(.some(.passcodeNotSet)): reason = "notEnrolled"
        case .some(.some(.biometryLockout)): reason = "lockout"
        default: reason = "notAvailable"
        }
        call.resolve(["available": false, "reason": reason])
    }

    /// Crée un secret aléatoire sous l'identifiant donné. Ne renvoie pas le secret.
    @objc func create(_ call: CAPPluginCall) {
        guard let id = Self.keyId(call) else { return call.reject("Identifiant invalide.", "invalid") }
        queue.async {
            var secret = Data(count: 32)
            defer { secret.resetBytes(in: 0..<secret.count) }
            let random = secret.withUnsafeMutableBytes { buffer -> OSStatus in
                guard let base = buffer.baseAddress else { return errSecAllocate }
                return SecRandomCopyBytes(kSecRandomDefault, buffer.count, base)
            }
            guard random == errSecSuccess else { return Self.reject(call, random) }
            guard let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil
            ) else { return Self.reject(call, errSecParam) }
            var item = Self.query(id)
            item[kSecAttrAccessControl as String] = access
            item[kSecValueData as String] = secret
            let status = SecItemAdd(item as CFDictionary, nil)
            guard status == errSecSuccess else { return Self.reject(call, status) }
            call.resolve()
        }
    }

    /// Demande Face ID / Touch ID et renvoie le secret (base64).
    @objc func read(_ call: CAPPluginCall) {
        guard let id = Self.keyId(call) else { return call.reject("Identifiant invalide.", "invalid") }
        let reason = call.getString("prompt") ?? "Déverrouiller votre wallet Kaspa."
        queue.async {
            let context = LAContext()
            context.localizedReason = reason
            context.localizedCancelTitle = "Annuler"
            var query = Self.query(id)
            query[kSecUseAuthenticationContext as String] = context
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            context.invalidate()
            guard status == errSecSuccess, let secret = result as? Data else {
                return Self.reject(call, status == errSecSuccess ? errSecInternalError : status)
            }
            call.resolve(["secret": secret.base64EncodedString()])
        }
    }

    /// Efface le secret. Réussit aussi s'il n'existe plus.
    @objc func discard(_ call: CAPPluginCall) {
        guard let id = Self.keyId(call) else { return call.reject("Identifiant invalide.", "invalid") }
        queue.async {
            let status = SecItemDelete(Self.query(id) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { return Self.reject(call, status) }
            call.resolve()
        }
    }

    private static func keyId(_ call: CAPPluginCall) -> String? {
        guard let id = call.getString("id"), !id.isEmpty, id.count <= 64 else { return nil }
        return id
    }

    private static func query(_ id: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id
        ]
    }

    private static func reject(_ call: CAPPluginCall, _ status: OSStatus) {
        let code: String
        switch status {
        case errSecUserCanceled: code = "cancelled"
        case errSecAuthFailed, errSecInteractionNotAllowed: code = "refused"
        case errSecItemNotFound: code = "notFound"
        default: code = "keychain"
        }
        call.reject("Trousseau : \(status)", code)
    }
}
