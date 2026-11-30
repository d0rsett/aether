use crate::{Error, Result};
use argon2::{
    password_hash::{phc::PasswordHash, PasswordHasher, PasswordVerifier},
    Algorithm, Argon2, Params, Version,
};
use std::io::Read;
use zeroize::Zeroizing;

pub fn random_id(prefix: &str) -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| Error::Random)?;
    Ok(format!(
        "{prefix}_{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ))
}

fn algorithm() -> Result<Argon2<'static>> {
    let params = Params::new(65536, 3, 1, Some(32)).map_err(|_| Error::PasswordHash)?;
    Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
}

pub fn hash_password(password: &str) -> Result<String> {
    if password.chars().count() < 12
        || password.len() > 1024
        || password.chars().any(char::is_control)
    {
        return Err(Error::PasswordPolicy);
    }
    algorithm()?
        .hash_password(password.as_bytes())
        .map(|h| h.to_string())
        .map_err(|_| Error::PasswordHash)
}

pub fn verify_password(password: &str, phc: &str) -> Result<bool> {
    if password.len() > 1024 || phc.len() > 512 {
        return Err(Error::PasswordHash);
    }
    let parsed = PasswordHash::new(phc).map_err(|_| Error::PasswordHash)?;
    // Do not allow modified metadata to select unbounded Argon2 resource costs.
    if parsed.algorithm.as_str() != "argon2id"
        || parsed.version != Some(19)
        || parsed.params.get_decimal("m") != Some(65536)
        || parsed.params.get_decimal("t") != Some(3)
        || parsed.params.get_decimal("p") != Some(1)
    {
        return Err(Error::PasswordHash);
    }
    match algorithm()?.verify_password(password.as_bytes(), &parsed) {
        Ok(()) => Ok(true),
        Err(argon2::password_hash::Error::PasswordInvalid) => Ok(false),
        Err(_) => Err(Error::PasswordHash),
    }
}

pub fn read_password(stdin: bool) -> Result<Zeroizing<String>> {
    if !stdin {
        let password = Zeroizing::new(rpassword::prompt_password("Owner password: ")?);
        let confirmation = Zeroizing::new(rpassword::prompt_password("Confirm password: ")?);
        if *password != *confirmation {
            return Err(Error::Configuration("Passwords do not match".into()));
        }
        return Ok(password);
    }
    let mut password = Zeroizing::new(String::new());
    std::io::stdin().take(1027).read_to_string(&mut password)?;
    if password.ends_with('\n') {
        password.pop();
        if password.ends_with('\r') {
            password.pop();
        }
    }
    if password.len() > 1024 {
        return Err(Error::PasswordPolicy);
    }
    Ok(password)
}
