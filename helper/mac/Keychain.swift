// `updraft-helper --keychain get|set|delete`: keeps the Claude key in the macOS Keychain. It runs as its own short
// command so the key never appears in a command line, a log or a settings file: `set` reads it from stdin and `get`
// prints it to stdout, both over a private pipe to Updraft. Macs trust this helper with the key, so it only answers
// Updraft itself: any other program simply running it gets nothing. This raises the bar rather than closing the door: a
// program determined to could still arrange to be replaced by Updraft after starting this. Closing that needs an Apple
// certificate.

import CryptoKit
import Foundation
import Security

let keychainNotFoundExit: Int32 = 44

func keychainQuery() -> [String: Any] {
  let service = ProcessInfo.processInfo.environment["UPDRAFT_KEYCHAIN_SERVICE"] ?? "Updraft Claude key"
  return [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: service,
    kSecAttrAccount as String: "anthropic-api-key",
  ]
}

func keychainFail(_ status: OSStatus) -> Never {
  let reason = SecCopyErrorMessageString(status, nil) as String? ?? "status \(status)"
  FileHandle.standardError.write(Data("Keychain: \(reason)\n".utf8))
  exit(1)
}

/// The app's signature as macOS can check it, built from this helper's own certificate. Nil if this helper has no
/// certificate, which only happens in a development or ad-hoc build: nothing is trusted with the real key there.
func updraftRequirement() -> String? {
  var me: SecCode?
  var staticMe: SecStaticCode?
  var info: CFDictionary?
  guard SecCodeCopySelf([], &me) == errSecSuccess, let me,
    SecCodeCopyStaticCode(me, [], &staticMe) == errSecSuccess, let staticMe,
    SecCodeCopySigningInformation(staticMe, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
    let certificates = (info as NSDictionary?)?[kSecCodeInfoCertificates as String] as? [SecCertificate],
    let leaf = certificates.first
  else { return nil }
  let hash = Insecure.SHA1.hash(data: SecCertificateCopyData(leaf) as Data).map { String(format: "%02x", $0) }.joined()
  return "identifier \"com.tallteezsteez.updraft\" and certificate leaf = H\"\(hash)\""
}

/// True when the program that started this helper is Updraft, signed with the same certificate as this helper.
func startedByUpdraft() -> Bool {
  guard let wanted = updraftRequirement() else { return true }
  var requirement: SecRequirement?
  var parent: SecCode?
  let attributes = [kSecGuestAttributePid as String: NSNumber(value: getppid())] as CFDictionary
  guard SecRequirementCreateWithString(wanted as CFString, [], &requirement) == errSecSuccess, let requirement,
    SecCodeCopyGuestWithAttributes(nil, attributes, [], &parent) == errSecSuccess, let parent
  else { return false }
  return SecCodeCheckValidity(parent, [], requirement) == errSecSuccess
}

func runKeychainCommand(_ command: String) -> Never {
  guard startedByUpdraft() else {
    FileHandle.standardError.write(Data("Keychain: only Updraft can use this\n".utf8))
    exit(3)
  }
  switch command {
  case "get":
    var query = keychainQuery()
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { exit(keychainNotFoundExit) }
    guard status == errSecSuccess, let data = result as? Data else { keychainFail(status) }
    FileHandle.standardOutput.write(data)
    exit(0)
  case "set":
    let secret = FileHandle.standardInput.readDataToEndOfFile()
    guard !secret.isEmpty else {
      FileHandle.standardError.write(Data("Keychain: nothing to save\n".utf8))
      exit(1)
    }
    let updated = SecItemUpdate(keychainQuery() as CFDictionary, [kSecValueData as String: secret] as CFDictionary)
    if updated == errSecSuccess { exit(0) }
    guard updated == errSecItemNotFound else { keychainFail(updated) }
    var item = keychainQuery()
    item[kSecValueData as String] = secret
    item[kSecAttrLabel as String] = "Updraft: Claude API key"
    let added = SecItemAdd(item as CFDictionary, nil)
    guard added == errSecSuccess else { keychainFail(added) }
    exit(0)
  case "delete":
    let status = SecItemDelete(keychainQuery() as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { keychainFail(status) }
    exit(0)
  default:
    FileHandle.standardError.write(Data("Keychain: unknown command\n".utf8))
    exit(2)
  }
}
